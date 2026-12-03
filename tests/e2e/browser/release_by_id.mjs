// "Know the exact pressing?": a master link is explained and selects nothing; a release link
// selects that release and places its 3 tracks.
import { launch, outputDir, expect } from './bidi.mjs';
import { APP, waitFor, importAll, problems } from './app.mjs';
const OUT = outputDir();
let b;
const state = () => b.eval(`${APP} return JSON.stringify({ release: a.selectedRelease?.title || null, tracks: a.detectedTracks.length,
  regions: a.waveformRegions ? a.waveformRegions.getRegions().filter(r => String(r.id).startsWith('track-')).length : 0,
  notice: a.releaseIdNotice, analyzing: a.analyzing, loading: a.waveformLoading, file: a.currentFileId });`);
try {
  b = await launch(OUT);
  await importAll(b);
  await waitFor(b, state, s => !!s.file, 'the imported recording');
  await b.eval(`${APP} a.releaseIdInput = 'https://www.discogs.com/master/99'; await a.openReleaseById(); return '1';`);
  let s = await waitFor(b, state, s => /master release/.test(s.notice || ''), 'the master-link explanation');
  console.log('master link ->', JSON.stringify(s));
  expect(s.release === null, 'no release selected from a master link');
  await b.shot(`${OUT}/id-1-master-notice.png`);
  const input = 'https://www.discogs.com/release/424243-Verify-Artist-Right-Pressing';
  await b.eval(`${APP} a.releaseIdInput = ${JSON.stringify(input)}; await a.openReleaseById(); return '1';`);
  s = await waitFor(b, state, s => s.release === 'Right Pressing' && s.regions === 3 && !s.analyzing && !s.loading, 'the release and 3 regions');
  console.log('release link ->', JSON.stringify(s));
  await b.shot(`${OUT}/id-2-selected.png`);
  expect(problems(b.logs).length === 0, `no console errors: ${problems(b.logs).join(' | ')}`);
  console.log('PASS');
} catch (e) { console.log('FAIL', e.message); process.exitCode = 1; }
finally { if (b) await b.close(); }
