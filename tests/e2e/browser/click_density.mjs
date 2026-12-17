// Click scan, density strip, per-track strength. Needs a recording WITH clicks (see README: the
// "clicky" recording). Expect: after "Scan for clicks" the density canvas on the waveform has drawn
// ticks, the track rows show non-zero click counts, and choosing a strength on one row puts it into
// the /api/process request (read from a stubbed fetch: nothing is exported, Discogs is the seeded fake).
import { launch, outputDir, expect } from './bidi.mjs';
import { APP, waitFor, importAll, problems } from './app.mjs';
const OUT = outputDir();
let b;
const state = () => b.eval(`${APP} const canvas = a._clickCanvas;   // inside WaveSurfer's shadow root, so document.querySelector cannot see it
  let inked = 0;
  if (canvas && canvas.width > 1) { const px = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    for (let i = 3; i < px.length; i += 4) if (px[i] > 0) inked++; }
  const scan = a.clickScanFor();
  return JSON.stringify({ release: a.selectedRelease?.title || null, regions: a.waveformRegions ? a.waveformRegions.getRegions().filter(x => String(x.id).startsWith('track-')).length : 0,
    loading: a.waveformLoading, analyzing: a.analyzing, results: a.searchResults.length,
    scan: scan ? { status: scan.status, strength: scan.strength, requested: scan.requested, clicks: (scan.times || []).length } : null,
    canvas: !!canvas && canvas.isConnected, inked,
    stripAtBottom: canvas ? Math.abs(canvas.getBoundingClientRect().bottom - canvas.parentElement.getBoundingClientRect().bottom) < 1 : null, rowCounts: [...document.querySelectorAll('[data-testid=click-count]')].map(el => el.textContent.trim()),
    legend: document.querySelector('[data-testid=click-legend]')?.offsetParent !== null,
    declickSelects: document.querySelectorAll('select[aria-label="Click removal for this track"]').length });`);
const settled = s => !s.loading && !s.analyzing;
try {
  b = await launch(OUT);
  await importAll(b);
  let s = await waitFor(b, state, s => s.results >= 2, 'search results');
  await b.eval(`${APP} await a.chooseResult(a.searchResults.find(r => r.title === 'Right Pressing')); return '1';`);
  s = await waitFor(b, state, s => s.regions === 3 && settled(s), '3 track regions');
  console.log('1 tracks placed', JSON.stringify(s));
  // A scan cached by an earlier run in the same container is picked up on selection; only a fresh one starts empty
  if (s.scan === null) expect(s.rowCounts.every(text => text === '—'), 'before a scan the counts read "—"');
  expect(s.declickSelects === 3, 'every row has a Declick select');
  await b.eval(`document.querySelector('[data-testid=scan-clicks]').click(); return '1';`);
  s = await waitFor(b, state, s => s.scan?.status === 'done' && s.canvas && s.inked > 0, 'scan done and strip drawn', 90000);
  console.log('2 scanned', JSON.stringify(s));
  expect(s.scan.clicks > 0, `clicks found (${s.scan.clicks})`);
  expect(s.scan.requested === 'off' && s.scan.strength === 'medium', 'click removal off scans at Medium');
  expect(s.rowCounts.some(text => Number(text) > 0), `a row shows a non-zero count (${s.rowCounts.join(', ')})`);
  expect(s.legend, 'the legend shows');
  expect(s.stripAtBottom === true, 'the strip sits at the bottom edge of the waveform');
  await b.eval(`document.getElementById('waveform-area')?.scrollIntoView(); return '1';`); await b.sleep(500);
  await b.shot(`${OUT}/click-strip.png`);
  // Per-track strength on row 2 (index 1), then read the export request
  await b.eval(`const select = document.querySelectorAll('select[aria-label="Click removal for this track"]')[1];
    select.value = 'strong'; select.dispatchEvent(new Event('change', { bubbles: true })); return '1';`);
  const body = await b.eval(`${APP} a.startProcessPolling = () => {}; let sent = null; const realFetch = window.fetch;
    window.fetch = async (url, options) => { if (String(url).includes('/api/process')) { sent = JSON.parse(options.body); return { ok: true, json: async () => ({ job_id: a.currentFileId }) }; } return realFetch(url, options); };
    await a.processFile(); window.fetch = realFetch; return JSON.stringify(sent);`);
  const request = typeof body === "string" ? JSON.parse(body) : body;   // eval may hand back the parsed value
  console.log('3 export request', JSON.stringify({ declick: request.declick, boundaries: request.track_boundaries.map(x => x.declick ?? null) }));
  expect(request.track_boundaries[1]?.declick === 'strong', 'the second track carries "strong"');
  expect(request.track_boundaries[0]?.declick === undefined && request.track_boundaries[2]?.declick === undefined, 'other tracks follow the panel');
  expect(problems(b.logs).length === 0, `no console errors: ${problems(b.logs).join(' | ')}`);
  console.log('PASS');
} catch (e) { console.log('FAIL', e.message); process.exitCode = 1; }
finally { if (b) await b.close(); }
