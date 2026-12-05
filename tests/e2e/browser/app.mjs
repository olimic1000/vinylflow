// VinylFlow-specific helpers shared by the check scripts.
/** Prefix for page code: `a` is the app's Alpine state (all its fields and methods). */
export const APP = `const a = Alpine.$data(document.querySelector('[x-data]'));`;
/** Where proxy.mjs serves the app (same PROXY_PORT variable). */
export const APP_URL = `http://127.0.0.1:${Number(process.env.PROXY_PORT || 8765)}/`;

/** Wait until `cond(await read())` holds; throws with the last value after `ms`. */
export async function waitFor(b, read, cond, label, ms = 20000) {
  const t0 = Date.now(); let value;
  while (Date.now() - t0 < ms) { value = await read(); if (cond(value)) return value; await b.sleep(250); }
  throw new Error(`timeout waiting for ${label}: ${JSON.stringify(value)}`);
}

/**
 * Import every recording in the import folder. The server lists a file as importable only once it
 * has not changed for a few seconds (`stable`), so a file written just before the run is waited for.
 */
export async function importAll(b) {
  await b.goto(APP_URL);
  await waitFor(b, () => b.eval(`return JSON.stringify(!!window.Alpine && !!document.querySelector('[x-data]'));`), ok => ok, 'the app');
  await waitFor(b, () => b.eval(`${APP} a.importTab = 'folder'; await a.loadImportList();
    const files = a.importInfo?.files || []; return JSON.stringify(files.length > 0 && files.every(f => f.stable));`),
  ok => ok, 'stable recordings in the import folder (is one in $OUT/incoming?)', 30000);
  await b.eval(`${APP} a.importSelected = a.importInfo.files.map(f => f.name); await a.importSelectedFiles(); return '1';`);
}

/** Console lines worth showing (errors and warnings; Tailwind's CDN-build note excluded). */
export const problems = logs => logs.filter(l => /^(error|warn)/i.test(l) && !/tailwind/i.test(l));
