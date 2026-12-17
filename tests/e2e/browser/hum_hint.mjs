// Hum hint: a recording with 60 Hz hum in its gaps -> hint -> Turn on -> panel on at 60 Hz and /api/config agrees.
import { launch, outputDir, expect } from './bidi.mjs';
import { APP, APP_URL, waitFor, importAll, problems } from './app.mjs';
const OUT = outputDir();
let b;
const state = () => b.eval(`${APP} return JSON.stringify({ file: a.currentFileId, hum: a.humInfo[a.currentFileId] || null,
  suggestion: a.humSuggestion(), on: a.humFilter, freq: a.humFreq,
  hint: document.querySelector('[data-testid="hum-suggestion"]')?.offsetParent ? document.querySelector('[data-testid="hum-suggestion"]').innerText : null,
  toggle: document.querySelector('[data-testid="hum-control"] button')?.innerText });`);
try {
  b = await launch(OUT);
  await importAll(b);
  await waitFor(b, state, s => !!s.file, 'the imported recording');
  await waitFor(b, () => b.eval(`${APP} return JSON.stringify(a.searchResults.length)`), n => n >= 2, 'search results');
  await b.eval(`${APP} await a.chooseResult(a.searchResults.find(r => r.title === 'Wrong Pressing')); return '1';`);
  await waitFor(b, () => b.eval(`${APP} return JSON.stringify(a.detectedTracks.length > 0 && !a.analyzing && !a.waveformLoading)`), ok => ok, 'tracks detected');
  let s = await waitFor(b, state, s => s.hum && s.hum.status === 'done', 'hum analysis');
  console.log('analysis ->', JSON.stringify(s));
  expect(s.hum.detected === 60, 'hum detected at 60 Hz');
  s = await waitFor(b, state, s => /Hum detected at 60 Hz/.test(s.hint || ''), 'the visible hint');
  console.log('hint ->', JSON.stringify(s.hint));
  expect(s.on === false && /off/.test(s.toggle), 'hum removal starts off');
  await b.eval(`${APP} document.querySelector('[data-testid="hum-control"]').scrollIntoView({block:'center'}); return '1';`);
  await b.sleep(400);
  await b.shot(`${OUT}/hum-1-hint.png`);
  await b.eval(`${APP} [...document.querySelectorAll('[data-testid="hum-suggestion"] button')][0].click(); return '1';`);
  s = await waitFor(b, state, s => s.on === true && !s.hint, 'hum removal on, hint gone');
  console.log('after Turn on ->', JSON.stringify(s));
  expect(s.freq === 60 && /on/.test(s.toggle), 'panel shows on at 60 Hz');
  const cfgRaw = await b.eval(`const r = await fetch('/api/config'); return JSON.stringify(await r.json());`); const cfg = typeof cfgRaw === "string" ? JSON.parse(cfgRaw) : cfgRaw;
  console.log('config ->', cfg.hum_filter, cfg.hum_freq);
  expect(cfg.hum_filter === true && cfg.hum_freq === 60, '/api/config reports hum on at 60');
  await b.sleep(300);
  await b.shot(`${OUT}/hum-2-on.png`);
  expect(problems(b.logs).length === 0, `no console errors: ${problems(b.logs).join(' | ')}`);
  console.log('PASS');
} catch (e) { console.log('FAIL', e.message); process.exitCode = 1; }
finally { if (b) await b.close(); }
