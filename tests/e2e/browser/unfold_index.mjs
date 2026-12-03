// Index track (suite): "Split into parts" re-detects for the part count, "Keep as one track" folds back.
// Expect: 2 regions folded -> 3 split -> 2 folded again; once split, the mapping labels read
// "Suite In Two Movements: I. Allegro" / "...: II. Adagio", and with the prefix box unticked the bare titles.
import { launch, outputDir, expect } from './bidi.mjs';
import { APP, waitFor, importAll, problems } from './app.mjs';
const OUT = outputDir();
const b = await launch(OUT);
const WORK = 'Suite In Two Movements';
const state = () => b.eval(`${APP} const r = a.waveformRegions ? a.waveformRegions.getRegions() : [];
  return JSON.stringify({ release: a.selectedRelease?.title || null, positions: (a.selectedRelease?.tracks || []).map(t => t.position),
    regions: r.filter(x => String(x.id).startsWith('track-')).length, loading: a.waveformLoading, analyzing: a.analyzing,
    banner: a.editBanner, results: a.searchResults.length,
    index: a.indexTracks.map(e => [e.range, e.title, e.unfolded]),
    button: document.querySelector('[data-testid=index-tracks] button')?.textContent.trim() || null,
    buttonLabel: document.querySelector('[data-testid=index-tracks] button')?.getAttribute('aria-label') || null,
    options: [...document.querySelectorAll('select[aria-label="Discogs track for this track"]')].flatMap(select =>
      [...select.options].map(option => option.textContent.trim())) });`);
const settled = s => !s.loading && !s.analyzing;
const shotCard = name => b.eval(`document.getElementById('release-card').scrollIntoView(); return '1';`).then(() => b.sleep(500)).then(() => b.shot(`${OUT}/${name}`));
const clickSplitButton = () => b.eval(`document.querySelector('[data-testid=index-tracks] button').click(); return '1';`);
try {
  await importAll(b);
  let s = await waitFor(b, state, s => s.results >= 3, 'search results');
  console.log('1 imported + searched', JSON.stringify(s));
  await b.eval(`${APP} await a.chooseResult(a.searchResults.find(r => r.id === 424244)); return '1';`);
  s = await waitFor(b, state, s => s.regions === 2 && settled(s), 'folded: 2 regions');
  console.log('2 folded', JSON.stringify(s));
  expect(s.button === 'Split into parts' && s.buttonLabel === `Split ${WORK} into parts`, `the button names the work (${s.buttonLabel})`);
  await shotCard('unfold-1-folded.png');
  await clickSplitButton();
  s = await waitFor(b, state, s => s.regions === 3 && settled(s) && s.index[0]?.[2] === true, 'split: 3 regions');
  console.log('3 split', JSON.stringify(s));
  expect(s.button === 'Keep as one track' && s.buttonLabel === `Keep ${WORK} as one track`, `the button now keeps it as one (${s.buttonLabel})`);
  expect(s.options.includes(`A2 - ${WORK}: I. Allegro`) || s.options.some(label => label.endsWith(`${WORK}: I. Allegro`)),
    `the mapping reads "${WORK}: I. Allegro" (${s.options.join(' | ')})`);
  expect(s.options.some(label => label.endsWith(`${WORK}: II. Adagio`)), `the mapping reads "${WORK}: II. Adagio"`);
  await shotCard('unfold-2-split.png');
  // The prefix box off: bare part titles
  await b.eval(`document.getElementById('prefix-part-titles').click(); return '1';`);
  s = await waitFor(b, state, s => s.options.some(label => label.endsWith('- I. Allegro')), 'bare part titles');
  console.log('4 prefix off', JSON.stringify(s.options));
  expect(!s.options.some(label => label.includes(`${WORK}:`)), 'no work prefix once the box is unticked');
  expect(s.options.some(label => label.endsWith('- II. Adagio')), 'the second part reads bare too');
  await b.eval(`document.getElementById('prefix-part-titles').click(); return '1';`);
  await clickSplitButton();
  s = await waitFor(b, state, s => s.regions === 2 && settled(s) && s.index[0]?.[2] === false, 'folded again: 2 regions');
  console.log('5 folded again', JSON.stringify(s));
  await shotCard('unfold-3-folded-again.png');
  expect(problems(b.logs).length === 0, `no console errors: ${problems(b.logs).join(' | ')}`);
  console.log('PASS');
} catch (e) { console.log('FAIL', e.message); process.exitCode = 1; }
finally { await b.close(); }
