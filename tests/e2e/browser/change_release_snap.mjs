// Pick a release, hand-edit a cut, Change release, pick another, Snap to Discogs.
// Expect: 3 track regions and 2 dashed markers placed from the second release's lengths, no error notice.
import { launch, outputDir, expect } from './bidi.mjs';
import { APP, waitFor, importAll, problems } from './app.mjs';
const OUT = outputDir();
const SECOND_RELEASE_MARKERS_S = [40, 83];   // for the README's test recording (three 40 s tones, 3 s gaps)
const MARKER_TOLERANCE_S = 1.5;
let b;
const state = () => b.eval(`${APP} const r = a.waveformRegions ? a.waveformRegions.getRegions() : [];
  return JSON.stringify({ release: a.selectedRelease?.title || null, tracks: a.detectedTracks.map(t => [t.start, t.end].map(x => +x.toFixed(1))),
    regions: r.filter(x => String(x.id).startsWith('track-')).length,
    ghosts: r.filter(x => String(x.id).startsWith('expected-')).map(x => +x.start.toFixed(1)),
    waveform: !!a.waveform, loading: a.waveformLoading, analyzing: a.analyzing, banner: a.editBanner, edited: a.boundariesEdited,
    notice: a.rescanNotice, player: a.playerNotice, results: a.searchResults.length });`);
const settled = s => !s.loading && !s.analyzing;
try {
  b = await launch(OUT);
  await importAll(b);
  let s = await waitFor(b, state, s => s.results >= 2, 'search results');
  console.log('1 imported + searched', JSON.stringify(s));
  await b.eval(`${APP} await a.chooseResult(a.searchResults.find(r => r.title === 'Wrong Pressing')); return '1';`);
  const first = s = await waitFor(b, state, s => s.regions === 3 && s.ghosts.length === 2 && settled(s), 'regions after the first release');
  console.log('2 first release', JSON.stringify(s));
  await b.shot(`${OUT}/2-first-release.png`);
  // A hand edit, as a region drag would make it: the first cut moves 2 s earlier
  await b.eval(`${APP} const t = a.detectedTracks; t[0].end -= 2; t[0].duration = t[0].end - t[0].start; a.markEdited(); a.addTrackRegions(); return '1';`);
  await b.eval(`${APP} a.changeRelease(); return '1';`);
  await b.sleep(1000); s = await state(); console.log('3 after Change release', JSON.stringify(s));
  const visible = await b.eval(`const v = id => { const el = document.getElementById(id); return el ? getComputedStyle(el).display : 'missing'; }; return JSON.stringify({ search: v('discogs-search'), release: v('release-card') });`);
  console.log('3 visible:', JSON.stringify(visible));
  expect(visible.search !== 'none' && visible.release === 'none', 'the search card instead of the release card after Change release');
  await b.shot(`${OUT}/3-change-release.png`);
  await b.eval(`${APP} await a.chooseResult(a.searchResults.find(r => r.title === 'Right Pressing')); return '1';`);
  s = await waitFor(b, state, s => s.release === 'Right Pressing' && settled(s), 'the second release');
  console.log('4 second release (hand edits kept, banner asks first)', JSON.stringify(s));
  expect(s.banner && s.edited, 'the ask-first banner over the hand edits');
  await b.shot(`${OUT}/4-second-release.png`);
  await b.eval(`${APP} await a.snapToDiscogs(); return '1';`);
  s = await waitFor(b, state, s => s.regions === 3 && s.ghosts.length === 2 && settled(s) && !s.edited, 'Snap to Discogs');
  console.log('5 after Snap', JSON.stringify(s));
  expect(!s.player, `no player notice (got "${s.player}")`);
  expect(/^✅ Placed 3 tracks/.test(s.notice || ''), `the "Placed 3 tracks" notice (got "${s.notice}")`);
  // The two releases' lengths differ (0:30/0:50 vs 0:40/0:40), so their dashed markers do too: the
  // second release's sit about 40 s after each song's onset (0 s and 43.2 s here: 40 and 83 s)
  const near = (got, want) => got.length === want.length && got.every((x, i) => Math.abs(x - want[i]) <= MARKER_TOLERANCE_S);
  expect(near(s.ghosts, SECOND_RELEASE_MARKERS_S), `markers at about ${SECOND_RELEASE_MARKERS_S} s (got ${s.ghosts}; first release ${first.ghosts})`);
  await b.shot(`${OUT}/5-after-snap.png`);
  expect(problems(b.logs).length === 0, `no console errors: ${problems(b.logs).join(' | ')}`);
  console.log('PASS');
} catch (e) { console.log('FAIL', e.message); process.exitCode = 1; }
finally { if (b) await b.close(); }
