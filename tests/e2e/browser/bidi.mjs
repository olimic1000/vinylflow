// Minimal WebDriver BiDi client for headless Firefox (Node >= 22: built-in WebSocket).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const sleep = ms => new Promise(r => setTimeout(r, ms));
// The Firefox binary: macOS default; set FIREFOX for other systems (e.g. FIREFOX=$(which firefox)).
const FIREFOX = process.env.FIREFOX || '/Applications/Firefox.app/Contents/MacOS/firefox';
const BIDI_PORT = Number(process.env.BIDI_PORT || 9222);   // Firefox's remote-debugging port
const REQUEST_TIMEOUT_MS = 30000;   // one BiDi command (navigate, evaluate, screenshot)
const CONNECT_ATTEMPT_MS = 2000;     // one WebSocket handshake attempt with Firefox
const CLOSE_TIMEOUT_MS = 3000;       // ending the session on close
const PROFILE_FOLDER = 'vinylflow-firefox-profile';   // inside the output folder; deleted and recreated per run

/** The output folder a script was given (argv[2]): an existing absolute directory, else exit with usage. */
export function outputDir() {
  const dir = process.argv[2];
  if (!dir || !path.isAbsolute(dir) || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    console.error(`usage: node ${path.basename(process.argv[1])} <existing absolute output folder>`);
    process.exit(2);
  }
  return dir;
}

/**
 * Start headless Firefox with a throwaway profile in `<outDir>/vinylflow-firefox-profile` and open a
 * BiDi session. One script at a time per BIDI_PORT: the session goes to whichever Firefox answers there.
 */
export async function launch(outDir) {
  if (!outDir || !path.isAbsolute(outDir)) throw new Error(`launch needs an absolute output folder, got ${outDir}`);
  const profileDir = path.join(outDir, PROFILE_FOLDER);   // never the output folder itself: it is deleted first
  fs.rmSync(profileDir, { recursive: true, force: true }); fs.mkdirSync(profileDir, { recursive: true });
  // Throwaway profile, so nothing of the user's own Firefox is read or changed. Only the app's
  // traffic is ours to control: Firefox may still contact Mozilla's own services, as it does in
  // normal use (a dead-proxy profile did not stop them in Firefox 159).
  fs.writeFileSync(`${profileDir}/user.js`, [
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
    'user_pref("toolkit.telemetry.enabled", false);',
  ].join('\n'));
  if (!fs.existsSync(FIREFOX)) throw new Error(`Firefox not found at ${FIREFOX}: set FIREFOX=/path/to/firefox`);
  const ff = spawn(FIREFOX,
    ['--headless', '--no-remote', '--remote-debugging-port', String(BIDI_PORT), '-profile', profileDir, '--width', '1400', '--height', '1000'],
    { stdio: 'ignore' });
  let spawnError = null;
  ff.on('error', e => { spawnError = e; });
  let ws;
  try {
    for (let i = 0; i < 60 && !spawnError; i++) {
      await sleep(500);
      // A listener that accepts the connection but never completes the handshake must not hang us
      const attempt = new WebSocket(`ws://127.0.0.1:${BIDI_PORT}/session`);
      const opened = await new Promise(done => {
        const timer = setTimeout(() => done(false), CONNECT_ATTEMPT_MS);
        attempt.onopen = () => { clearTimeout(timer); done(true); };
        attempt.onerror = () => { clearTimeout(timer); done(false); };
      });
      if (opened) { ws = attempt; break; }
      try { attempt.close(); } catch {}
    }
    if (spawnError) throw new Error(`Firefox did not start (${spawnError.message}): set FIREFOX=/path/to/firefox`);
    if (!ws) throw new Error(`Firefox BiDi did not start on port ${BIDI_PORT} (in use? set BIDI_PORT)`);
  } catch (e) { ff.kill(); throw e; }
  let id = 0; const pending = new Map(); const logs = [];
  ws.onmessage = m => { const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) { const { ok, no } = pending.get(d.id); pending.delete(d.id); d.type === 'error' ? no(new Error(d.error + ': ' + d.message)) : ok(d.result); }
    else if (d.method === 'log.entryAdded') logs.push(`${d.params.level}: ${d.params.text}`); };
  // A closed socket or a command that never answers rejects instead of hanging the script.
  ws.onclose = () => { for (const { no } of pending.values()) no(new Error('Firefox closed the BiDi connection')); pending.clear(); };
  const send = (method, params = {}) => new Promise((ok, no) => {
    const i = ++id;
    const timer = setTimeout(() => { pending.delete(i); no(new Error(`BiDi ${method} timed out`)); }, REQUEST_TIMEOUT_MS);
    pending.set(i, { ok: v => { clearTimeout(timer); ok(v); }, no: e => { clearTimeout(timer); no(e); } });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  let context;
  try {
    await send('session.new', { capabilities: {} });
    await send('session.subscribe', { events: ['log.entryAdded'] });
    ({ context } = await send('browsingContext.create', { type: 'tab' }));
    await send('browsingContext.setViewport', { context, viewport: { width: 1400, height: 1000 } });
  } catch (e) { ws.close(); ff.kill(); throw e; }
  const api = {
    logs, send, context,
    goto: url => send('browsingContext.navigate', { context, url, wait: 'complete' }),
    async eval(expression) {
      const r = await send('script.evaluate', { expression: `(async () => { ${expression} })()`, target: { context }, awaitPromise: true, resultOwnership: 'none' });
      if (r.type === 'exception') throw new Error('page: ' + (r.exceptionDetails?.text || JSON.stringify(r.exceptionDetails)));
      return r.result?.value !== undefined ? JSON.parse(r.result.value) : undefined;
    },
    async shot(file, origin = 'document') {
      const r = await send('browsingContext.captureScreenshot', { context, origin });
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    },
    async close() {
      // A Firefox that already died would leave session.end waiting for the full command timeout
      if (ws.readyState === WebSocket.OPEN) {
        await Promise.race([send('session.end').catch(() => {}), sleep(CLOSE_TIMEOUT_MS)]);
      }
      ws.close(); ff.kill();
    },
    sleep,
  };
  return api;
}

/** Throw (failing the script) unless `condition` holds. */
export function expect(condition, message) {
  if (!condition) throw new Error(`expected ${message}`);
}
