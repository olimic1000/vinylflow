// Custom track + rename: name a track Discogs lacks with "Custom track...", rename another through its
// Rename button, and rename one part of a split index track. No cut moves, no re-detection runs, the
// dropdown shows the custom / renamed titles, and the export request carries custom_tracks.
// Needs the harness server's seeded releases: 424243 "Right Pressing" (A1-A3) and 424244 "Suite Pressing"
// (an index track over its parts).
import { launch, outputDir, expect } from './bidi.mjs';
import { APP, waitFor, importAll, problems } from './app.mjs';
const OUT = outputDir();
const b = await launch(OUT);
const state = () => b.eval(`${APP} const r = a.waveformRegions ? a.waveformRegions.getRegions() : [];
  return JSON.stringify({ results: a.searchResults.length, loading: a.waveformLoading, analyzing: a.analyzing,
    regions: r.filter(x => String(x.id).startsWith('track-')).length, mapping: [...a.customMapping],
    cuts: a.detectedTracks.map(t => [t.start, t.end].map(x => +x.toFixed(1))),
    positions: (a.selectedRelease?.tracks || []).map(t => t.position),
    options: [...document.querySelectorAll('select[aria-label="Discogs track for this track"]')].flatMap(select =>
      [...select.options].map(option => option.textContent.trim())),
    formOpen: !!a.trackForm, formError: a.trackForm?.error || '',
    formVisible: [...document.querySelectorAll('[data-testid=track-form]')].some(f => getComputedStyle(f).display !== 'none') });`);
const activeId = () => b.eval(`return JSON.stringify(document.activeElement?.id || '');`);
const settled = s => !s.loading && !s.analyzing;
const type = (testid, text) => b.eval(`const el = document.querySelector('[data-testid=${testid}]'); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true })); return '1';`);
const submitForm = () => b.eval(`const f = [...document.querySelectorAll('[data-testid=track-form]')].find(f => getComputedStyle(f).display !== 'none'); f.requestSubmit(); return '1';`);
// Capture the /api/process body instead of starting an export; the stub answers 400 so nothing runs.
const exportRequest = () => b.eval(`${APP}
  const sent = []; const realFetch = window.fetch;
  window.fetch = async (url, options) => { if (String(url).includes('/api/process')) { sent.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ detail: 'stub' }), { status: 400, headers: { 'Content-Type': 'application/json' } }); }
    return realFetch(url, options); };
  try { await a.processFile(); } finally { window.fetch = realFetch; }
  return JSON.stringify(sent[0] || null);`);   // b.eval already parses the JSON
try {
  await importAll(b);
  let s = await waitFor(b, state, s => s.results >= 3, 'search results');
  await b.eval(`${APP} await a.chooseResult(a.searchResults.find(r => r.title === 'Right Pressing')); return '1';`);
  s = await waitFor(b, state, s => s.regions === 3 && settled(s), 'Right Pressing: 3 regions');
  console.log('1 right pressing', JSON.stringify(s));
  const cuts = JSON.stringify(s.cuts);

  // "Custom track..." on row 3 through the real <select>: the form opens and the mapping stays as it was.
  await b.eval(`const sel = document.querySelectorAll('select[aria-label="Discogs track for this track"]')[2]; sel.value = 'custom'; sel.dispatchEvent(new Event('change', { bubbles: true })); return '1';`);
  s = await waitFor(b, state, s => s.formOpen && s.formVisible, 'the custom-track form');
  expect(JSON.stringify(s.mapping) === '[0,1,2]', `choosing the option leaves the mapping alone (${JSON.stringify(s.mapping)})`);
  // The add form opens with the position focused (a hidden field cannot take focus, so this also covers the next-frame retry)
  await waitFor(b, activeId, id => id === 'tf-pos-2', 'the add form to focus its position field', 3000);
  const buttonBorders = await b.eval(`return JSON.stringify([...document.querySelectorAll('[data-testid=track-form] .track-form-btn')].filter(el => el.offsetParent).map(el => getComputedStyle(el).borderTopWidth));`);
  expect(buttonBorders.length >= 1 && buttonBorders.every(width => width === '1px'), `the form's secondary buttons have a visible border (${buttonBorders})`);
  await type('track-form-title', 'Hidden Gem');
  await b.shot(`${OUT}/custom-1-form.png`);
  await submitForm();
  s = await waitFor(b, state, s => !s.formOpen && s.positions.length === 4, 'the custom track added');
  console.log('2 custom added', JSON.stringify(s));
  expect(s.options.includes('A4 - Hidden Gem (custom)'), `the dropdown shows the custom track (${s.options.join(' | ')})`);
  expect(JSON.stringify(s.mapping) === '[0,1,3]', `row 3 now maps to the custom track (${JSON.stringify(s.mapping)})`);

  // Rename row 2 through its Rename button.
  await b.eval(`document.querySelectorAll('[data-testid=rename-track]')[1].click(); return '1';`);
  await waitFor(b, state, s => s.formOpen && s.formVisible, 'the rename form');
  await waitFor(b, activeId, id => id === 'tf-title-1', 'the rename form to focus its title field', 3000);
  await type('track-form-title', 'Second Song (Remastered)');
  await submitForm();
  s = await waitFor(b, state, s => !s.formOpen && s.options.some(label => label.includes('(renamed)')), 'the rename applied');
  await waitFor(b, activeId, id => id === 'rename-track-1', 'Save to return the focus to the Rename button', 3000);
  console.log('3 renamed', JSON.stringify(s));
  expect(s.options.includes('A2 - Second Song (Remastered) (renamed)'), `the dropdown shows the renamed title (${s.options.join(' | ')})`);
  expect(JSON.stringify(s.cuts) === cuts && s.regions === 3, 'no cut moved and no region was added or removed');
  await b.eval(`document.querySelector('.track-grid').scrollIntoView(); return '1';`);
  await b.sleep(400);
  await b.shot(`${OUT}/custom-2-table.png`);
  const request = await exportRequest();
  console.log('4 export request', JSON.stringify(request));
  expect(JSON.stringify(request.custom_tracks) === JSON.stringify([
    { position: 'A2', title: 'Second Song (Remastered)' }, { position: 'A4', title: 'Hidden Gem' }]), 'custom_tracks carries the rename and the new track');
  expect(request.track_mapping.map(m => m.discogs).join() === 'A1,A2,A4', 'the third track is exported as the custom A4');

  // A part of a split index track: renamed inside its umbrella, the work stays split.
  await b.eval(`${APP} await a.chooseResult(a.searchResults.find(r => r.title === 'Suite Pressing')); return '1';`);
  await waitFor(b, state, s => s.regions >= 2 && settled(s), 'Suite Pressing detected');
  await b.eval(`document.querySelector('[data-testid=index-tracks] button').click(); return '1';`);
  s = await waitFor(b, state, s => s.regions === 3 && settled(s), 'the suite split into parts');
  const partPosition = s.positions[1];
  await b.eval(`document.querySelectorAll('[data-testid=rename-track]')[1].click(); return '1';`);
  await waitFor(b, state, s => s.formOpen && s.formVisible, 'the rename form for a part');
  await type('track-form-title', 'Allegro (live)');
  await submitForm();
  s = await waitFor(b, state, s => !s.formOpen && s.options.some(label => label.includes('Allegro (live)')), 'the part rename applied');
  console.log('5 part renamed', JSON.stringify(s));
  expect(s.options.some(label => label.includes('Allegro (live) (renamed)')), 'the dropdown shows the renamed part');
  const partRequest = await exportRequest();
  console.log('6 export request', JSON.stringify(partRequest));
  expect(JSON.stringify(partRequest.custom_tracks) === JSON.stringify([{ position: partPosition, title: 'Allegro (live)' }]), 'custom_tracks names the part');
  expect(partRequest.split_works.length === 1, `split_works says which work is split (${partRequest.split_works})`);
  // The export stub answers 400 on purpose, so its own 'Processing failed: Error: stub' log is expected
  const consoleProblems = problems(b.logs).filter(l => !/Processing failed: Error: stub$/.test(l));
  expect(consoleProblems.length === 0, `no console errors: ${consoleProblems.join(' | ')}`);
  console.log('PASS');
} catch (e) { console.log('FAIL', e.message); process.exitCode = 1; }
finally { await b.close(); }
