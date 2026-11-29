// Split an index track (suite / classical work) into its parts and back: tracks, targets,
// re-detection or banner, mapping reset, export positions, display titles, Undo and refusals.
// Also that borrowed lengths are placed by Discogs position once the tracklist has been split.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, '..', '..', 'backend', 'static', 'app.js'), 'utf8');
const vinylApp = new Function(src + ';return vinylApp;')();

// An async test that never reaches its end would exit 0 unnoticed (run.js judges exit codes only).
let finished = false;
process.on('exit', () => {
    if (!finished) {
        console.error('unfold_index tests did not finish');
        process.exitCode = 1;
    }
});

const realConsoleError = console.error;
const WORK = "Symphony No. 9 In E Minor, Op. 95 'From The New World'";
const movements = [['A2', 'I. Adagio', '9:30'], ['A3', 'II. Largo', '11:40'], ['B1', 'III. Scherzo', '8:10'], ['B2', 'IV. Allegro', '11:20']]
    .map(([position, title, duration]) => ({ position, title, duration }));
// The work sits at its first movement's position (A2), like the server's umbrella track
const mkRelease = () => ({ id: 424244, artist: 'Dvorak', title: 'New World', tracks: [
    { position: 'A1', title: 'Prelude', duration: '2:00' },
    { position: 'A2', title: WORK, duration: '40:40', parts: movements.map(m => ({ ...m })) },
    { position: 'B3', title: 'Encore', duration: '3:00' }] });

function mk() {
    const a = vinylApp();
    a.$nextTick = async () => {};
    a.currentFileId = 'f1';
    a.uploadedFiles = [{ id: 'f1', filename: 'one.wav' }];
    a.currentFile = a.uploadedFiles[0];
    a.selectedRelease = mkRelease();
    a.selectedSides = ['A', 'B'];
    a.detectedTracks = [1, 2, 3].map(n => ({ number: n, start: n * 10, end: n * 10 + 9, ignored: false }));
    a.refreshRegionLabels = () => {};
    a.redetects = 0;
    a.redetectForTargets = () => { a.redetects++; return Promise.resolve(true); };
    return a;
}
const click = a => a.runToastAction(a.toasts[a.toasts.length - 1].id);
const positions = a => a.selectedRelease.tracks.map(t => t.position);
const lastToast = a => a.toasts[a.toasts.length - 1];

(async () => {
    // ---- the listing ----
    let a = mk();
    assert.deepStrictEqual(a.indexTracks.map(e => [e.title, e.range, e.unfolded, e.umbrella.parts.length]), [[WORK, 'A2–B2', false, 4]]);
    assert.strictEqual(a.targetTracks.length, 3);

    // ---- split: parts replace the umbrella, side chips and targets follow ----
    const shared = a.selectedRelease;
    const sharedJson = JSON.stringify(shared);
    a.setIndexUnfolded(a.indexTracks[0], true);
    assert.deepStrictEqual(positions(a), ['A1', 'A2', 'A3', 'B1', 'B2', 'B3']);
    assert.notStrictEqual(a.selectedRelease, shared, 'copy-on-write: a new release object is installed');
    assert.strictEqual(JSON.stringify(shared), sharedJson, 'the shared release object is never mutated');
    assert.deepStrictEqual(a.selectedRelease.tracks.slice(1, 5).map(t => t.title), movements.map(m => m.title));
    assert.strictEqual(a.selectedRelease.tracks[2].duration, '11:40', 'parts carry their own length');
    assert.deepStrictEqual(a.sideChips.map(g => [g.side, g.tracks.length]), [['A', 3], ['B', 3]]);
    assert.strictEqual(a.targetTracks.length, 6);
    assert.strictEqual(a.indexTracks[0].unfolded, true);
    assert.strictEqual(a.indexTracks[0].count, 4);
    assert.strictEqual(a.redetects, 1, 'detection re-runs for the new count');
    assert.deepStrictEqual([...a.customMapping], [0, 1, 2], 'mapping reset to the first targets');
    assert.strictEqual(a.trackCountMismatch, true);

    // ---- the export request carries part positions and the prefix choice ----
    const sent = [];
    global.fetch = async (url, options) => {
        sent.push({ url, body: JSON.parse(options.body) });
        // No job_id: processFile stops right after sending, so no polling timer is started.
        return { ok: false, status: 400, json: async () => ({ detail: 'stub' }) };
    };
    const consoleError = realConsoleError;
    console.error = () => {};   // the stubbed failure is logged by processFile
    a.notifyError = () => {};
    a.detectedTracks = [1, 2, 3, 4, 5, 6].map(n => ({ number: n, start: n * 10, end: n * 10 + 9, ignored: false }));
    a.resetMappingToTargets();
    await a.processFile();
    assert.deepStrictEqual(sent[0].body.track_mapping.map(m => m.discogs), ['A1', 'A2', 'A3', 'B1', 'B2', 'B3']);
    assert.strictEqual(sent[0].body.prefix_part_titles, true);
    assert.deepStrictEqual(sent[0].body.split_works, ['A2'], 'the client says which works are split (the umbrella position)');
    a.prefixPartTitles = false;
    await a.processFile();
    assert.strictEqual(sent[1].body.prefix_part_titles, false);
    a.prefixPartTitles = true;
    a.setIndexUnfolded(a.indexTracks[0], false);
    await a.processFile();
    assert.deepStrictEqual(sent[sent.length - 1].body.split_works, [], 'folded: nothing is split');
    console.error = consoleError;

    // ---- keeping the parts as one track puts the umbrella back (a copy again) ----
    a = mk();
    a.setIndexUnfolded(a.indexTracks[0], true);
    const split = a.selectedRelease;
    a.setIndexUnfolded(a.indexTracks[0], false);
    assert.notStrictEqual(a.selectedRelease, split);
    assert.deepStrictEqual(positions(a), ['A1', 'A2', 'B3']);
    assert.strictEqual(a.selectedRelease.tracks[1].title, WORK);
    assert.strictEqual(a.selectedRelease.tracks[1].parts.length, 4);
    assert.strictEqual(a.selectedRelease.tracks[1].duration, '40:40');
    assert.strictEqual(split.tracks.length, 6, 'the split copy is untouched by the merge');

    // ---- Undo restores the folded release and the target count ----
    a = mk();
    const before = JSON.stringify(a.selectedRelease);
    a.setIndexUnfolded(a.indexTracks[0], true);
    assert.strictEqual(lastToast(a).action.label, 'Undo');
    click(a);
    assert.strictEqual(JSON.stringify(a.selectedRelease), before);
    assert.strictEqual(a.targetTracks.length, 3);
    assert.strictEqual(a.redetects, 2);

    // ---- Undo is refused once a later edit replaced the release copy ----
    a = mk();
    a.setIndexUnfolded(a.indexTracks[0], true);
    const splitCopy = a.selectedRelease;
    a.selectedRelease = { ...splitCopy, tracks: splitCopy.tracks.map(t => ({ ...t })) };   // any later release edit
    const refusedRedetects = a.redetects;
    click(a);
    assert.strictEqual(a.selectedRelease.tracks.length, 6, 'the later edit is kept');
    assert.strictEqual(a.redetects, refusedRedetects);
    assert.strictEqual(lastToast(a).type, 'warning');

    // ---- a split drops a stale donor list; a side only the parts had vanishes on merge ----
    a = mk();
    a.donors = { releaseId: 424244, status: 'done', checked: 1, budget: 12, list: [{ release_id: 9 }], error: '' };
    a.setIndexUnfolded(a.indexTracks[0], true);
    assert.strictEqual(a.donors.status, 'idle');
    a = mk();
    a.selectedRelease.tracks.pop();   // the work now ends the release
    a.setIndexUnfolded(a.indexTracks[0], true);
    assert.deepStrictEqual(a.sideChips.map(g => g.side), ['A', 'B']);
    a.selectedSides = ['B'];
    a.setIndexUnfolded(a.indexTracks[0], false);
    assert.deepStrictEqual(a.sideChips.map(g => g.side), ['A']);
    assert.deepStrictEqual([...a.selectedSides], ['A'], 'a vanished side is dropped from the selection');

    // ---- hand edits: ask first instead of re-detecting ----
    a = mk();
    a.boundariesEdited = true;
    a.setIndexUnfolded(a.indexTracks[0], true);
    assert.strictEqual(a.editBanner, true);
    assert.strictEqual(a.redetects, 0);

    // ---- refused while detecting or exporting ----
    a = mk();
    a.analyzing = true;
    a.setIndexUnfolded(a.indexTracks[0], true);
    assert.deepStrictEqual(positions(a), ['A1', 'A2', 'B3']);
    a = mk();
    a.isProcessing = true;
    a.uploadedFiles[0].status = 'processing';
    a.setIndexUnfolded(a.indexTracks[0], true);
    assert.deepStrictEqual(positions(a), ['A1', 'A2', 'B3'], 'exporting recording is read-only');

    // ---- "Work: Part" display titles (mirror of MetadataHandler._part_title) ----
    a = mk();
    a.setIndexUnfolded(a.indexTracks[0], true);
    const part = a.selectedRelease.tracks[2];
    assert.strictEqual(a.prefixPartTitles, true, 'prefix is on by default');
    assert.strictEqual(a.partDisplayTitle(part), `${WORK}: II. Largo`);
    assert.strictEqual(a.partDisplayTitle({ title: 'Encore' }), 'Encore', 'a non-part track is unchanged');
    assert.strictEqual(a.partDisplayTitle({ title: `${WORK.toUpperCase()} - II`, umbrella: { title: WORK } }),
        `${WORK.toUpperCase()} - II`, 'a part already starting with the work title (any case) is left alone');
    assert.strictEqual(a.partDisplayTitle({ title: '', umbrella: { title: WORK } }), WORK, 'empty part title falls back to the work');
    assert.strictEqual(a.partDisplayTitle({ title: 'X', umbrella: { title: '' } }), 'X');
    assert.strictEqual(a.trackOptionLabel(part), `A3 - ${WORK}: II. Largo`, 'the mapping dropdown labels parts with the display title');
    const firstPart = part.umbrella.parts[0].title;
    assert.strictEqual(a.partPrefixExample, `${WORK}: ${firstPart}`, 'checkbox example: the first split part, prefixed');
    a.prefixPartTitles = false;
    assert.strictEqual(a.partDisplayTitle(part), 'II. Largo');
    assert.strictEqual(a.trackOptionLabel(part), 'A3 - II. Largo');
    assert.strictEqual(a.partPrefixExample, firstPart, 'checkbox example follows the toggle');
    // An Undo of an unrelated edit (same release) leaves a later prefix choice alone; one that puts
    // back a different release brings that release's choice back
    const snapshot = a.snapshotEdits();
    a.prefixPartTitles = true;
    a.restoreEdits(snapshot);
    assert.strictEqual(a.prefixPartTitles, true, 'same release: the later choice stays');
    const other = { ...snapshot, selectedRelease: { ...mkRelease(), id: 5 } };
    a.prefixPartTitles = true;
    a.restoreEdits({ ...other, prefixPartTitles: false });
    assert.strictEqual(a.prefixPartTitles, false, 'another release: its own choice comes back');
    a.prefixPartTitles = false;
    // choosing another release resets the toggle
    a.loadAlbumDescription = () => {};
    a.selectRelease(mkRelease());
    assert.strictEqual(a.prefixPartTitles, true);

    // ---- borrowed lengths are placed by position once the tracklist was split ----
    const noLengths = () => ({ id: 77, artist: 'A', title: 'T', tracks: [
        { position: 'A1', title: 'Prelude', duration: '' },
        { position: 'A2', title: WORK, duration: '', parts: movements.map(m => ({ ...m, duration: '' })) },
        { position: 'B3', title: 'Encore', duration: '' }] });
    // The server's indexes: 0 = A1, 1 = the umbrella (A2), 2 = B3.  Positions say which track each is.
    const donorFor = lengths => ({
        release_id: 9, label: 'Reissue', year: 2005, country: 'US', format: 'Vinyl, LP', matched: 2, missing: 3,
        lengths, positions: { '0': 'A1', '1': 'A2', '2': 'B3' }
    });
    const lengthsOf = release => release.tracks.map(t => `${t.position}=${t.duration}`);
    const withDonor = (donor, split) => {
        const app = mk();
        app.selectedRelease = noLengths();
        if (split) app.setIndexUnfolded(app.indexTracks[0], true);
        app.donors = { releaseId: 77, status: 'done', checked: 1, budget: 12, list: [donor], error: '' };
        return app;
    };
    // A donor length for the work itself cannot go on a split part (the whole-work length is not a
    // movement's); the one for a track after the split lands on that track, not on a shifted index
    a = withDonor(donorFor({ '0': '2:00', '1': '40:00', '2': '3:00' }), true);
    assert.deepStrictEqual(a.donorFills(a.donors.list[0]), [{ index: 0, length: '2:00' }, { index: 5, length: '3:00' }]);
    assert.strictEqual(a.visibleDonors[0].matched, 2);
    a.applyDonor(a.visibleDonors[0]);
    assert.deepStrictEqual(lengthsOf(a.selectedRelease), ['A1=2:00', 'A2=', 'A3=', 'B1=', 'B2=', 'B3=3:00'],
        'B3 got its own length although its index moved from 2 to 5; the parts stay empty');
    // Not split: the same reply fills the umbrella and the tracks around it
    a = withDonor(donorFor({ '0': '2:00', '1': '40:00', '2': '3:00' }), false);
    a.applyDonor(a.visibleDonors[0]);
    assert.deepStrictEqual(lengthsOf(a.selectedRelease), ['A1=2:00', 'A2=40:00', 'B3=3:00']);
    // An index-keyed reply that cannot be placed (no positions, or a position the release lacks) is skipped
    a = withDonor({ ...donorFor({ '2': '3:00' }), positions: {} }, true);
    assert.deepStrictEqual(a.donorFills(a.donors.list[0]), []);
    a = withDonor({ ...donorFor({ '2': '3:00' }), positions: { '2': 'C9' } }, true);
    assert.deepStrictEqual(a.donorFills(a.donors.list[0]), []);
    // The disagreement recount names tracks by position too: index 2 is B3, which is on side B only
    a = withDonor({ ...donorFor({ '0': '2:00' }), compared: 2, disagree: 1, compared_indexes: [0, 2], disagree_indexes: [2] }, true);
    a.selectedSides = ['A'];
    assert.deepStrictEqual([a.visibleDonors[0].compared, a.visibleDonors[0].disagree], [1, 0]);
    a.selectedSides = ['A', 'B'];
    assert.deepStrictEqual([a.visibleDonors[0].compared, a.visibleDonors[0].disagree], [2, 1]);
    // Undo of a borrow is refused once the tracks were split or merged since (it would discard that)
    a = withDonor(donorFor({ '0': '2:00', '2': '3:00' }), false);
    a.applyDonor(a.visibleDonors[0]);
    const borrowToast = lastToast(a).id;
    a.setIndexUnfolded(a.indexTracks[0], true);
    a.runToastAction(borrowToast);
    assert.strictEqual(a.selectedRelease.tracks.length, 6, 'the split survives the stale borrow Undo');
    assert.strictEqual(a.lengthsBorrowedFrom.length, 1);

    // ---- Undo restores the sides only while they still are what the edit left ----
    a = mk();
    a.setIndexUnfolded(a.indexTracks[0], true);
    const undoSplit = lastToast(a).id;
    a.toggleSide('B');   // the user decides this recording is side A only
    assert.deepStrictEqual([...a.selectedSides], ['A']);
    a.runToastAction(undoSplit);
    assert.deepStrictEqual([...a.selectedSides], ['A'], 'a side choice made after the split survives its Undo');
    a = mk();
    a.selectedRelease.tracks.pop();   // the work ends the release: its parts hold side B
    a.setIndexUnfolded(a.indexTracks[0], true);
    a.selectedSides = ['B'];
    a.setIndexUnfolded(a.indexTracks[0], false);   // side B vanishes, the selection becomes A
    assert.deepStrictEqual([...a.selectedSides], ['A']);
    a.runToastAction(lastToast(a).id);
    assert.deepStrictEqual([...a.selectedSides], ['B'], 'untouched since: Undo gives the sides back');

    // ---- "all sides" stays all when the parts add a side ----
    const crossing = () => ({ id: 6, artist: 'X', title: 'T', tracks: [
        { position: 'A1', title: 'One', duration: '' },
        { position: 'B1', title: WORK, duration: '', parts: [['B1', 'I'], ['C1', 'II']].map(([position, title]) => ({ position, title, duration: '' })) }] });
    a = mk();
    a.selectedRelease = crossing();
    a.selectedSides = ['A', 'B'];
    a.setIndexUnfolded(a.indexTracks[0], true);
    assert.deepStrictEqual(a.sideChips.map(g => g.side), ['A', 'B', 'C']);
    assert.deepStrictEqual([...a.selectedSides], ['A', 'B', 'C'], 'all sides stays all');
    a = mk();
    a.selectedRelease = crossing();
    a.selectedSides = ['A'];
    a.setIndexUnfolded(a.indexTracks[0], true);
    assert.deepStrictEqual([...a.selectedSides], ['A'], 'a partial selection stays partial');

    // ---- a position two non-part tracks share cannot place a length ----
    a = mk();
    a.selectedRelease = { id: 8, artist: 'X', title: 'T', tracks: [
        { position: 'A1', title: 'One', duration: '' }, { position: 'A1', title: 'One again', duration: '' },
        { position: 'A2', title: WORK, duration: '', parts: movements.map(m => ({ ...m })) }] };
    a.setIndexUnfolded(a.indexTracks[0], true);
    assert.strictEqual(a.donorTrackIndex('A1', '0'), -1, 'ambiguous after a split: skipped');
    assert.strictEqual(a.donorTrackIndex('A1', ''), -1);
    assert.strictEqual(a.donorTrackIndex('B3', '9'), -1, 'a position the release lacks');

    // ---- a refused borrow Undo does not claim the lengths are gone ----
    a = mk();
    a.selectedRelease = { id: 5, artist: 'X', title: 'T', tracks: [
        { position: 'A1', title: 'Prelude', duration: '' },
        { position: 'A2', title: WORK, duration: '', parts: movements.map(m => ({ ...m, duration: '' })) }] };
    a.donors = { releaseId: 5, status: 'done', checked: 1, budget: 12, error: '', list: [{
        release_id: 9, label: 'R', year: 2000, country: 'US', format: 'LP', matched: 1, missing: 2,
        lengths: { '0': '2:00' }, positions: { '0': 'A1' } }] };
    a.applyDonor(a.visibleDonors[0]);
    const undoBorrow = lastToast(a).id;
    a.setIndexUnfolded(a.indexTracks[0], true);
    a.runToastAction(undoBorrow);
    assert.strictEqual(a.selectedRelease.tracks[0].duration, '2:00', 'the borrowed length is still applied');
    assert.strictEqual(lastToast(a).type, 'warning');
    assert.ok(!/no longer applied/.test(lastToast(a).message), lastToast(a).message);

    // ---- the split is remembered per release id: a second recording of the album starts split ----
    const requestOf = async app => {
        app.detectedTracks = [1, 2, 3, 4, 5, 6].map(n => ({ number: n, start: n * 10, end: n * 10 + 9, ignored: false }));
        app.resetMappingToTargets();
        sent.length = 0;
        console.error = () => {};
        await app.processFile();
        console.error = realConsoleError;
        return sent[0].body;
    };
    a = mk();
    a.loadAlbumDescription = () => {};
    a.notifyError = () => {};
    a.setIndexUnfolded(a.indexTracks[0], true);
    const firstRecordingRelease = a.selectedRelease;
    a.currentFileId = 'f2';   // the user opens the other recording and picks the same release (a fresh search result)
    a.clearEditState();
    a.selectRelease(mkRelease());
    assert.deepStrictEqual(positions(a), ['A1', 'A2', 'A3', 'B1', 'B2', 'B3'], 'the same release comes up split');
    assert.deepStrictEqual((await requestOf(a)).split_works, ['A2'], 'and its request says so');
    assert.notStrictEqual(a.selectedRelease, firstRecordingRelease);
    const autoToast = a.toasts.find(toast => /as on your other recording/.test(toast.message));
    assert.strictEqual(autoToast.message, `Split ${WORK} into parts, as on your other recording.`, 'the auto-split says so');
    assert.strictEqual(autoToast.action.label, 'Undo');
    // another release id is unaffected
    const otherRelease = { ...mkRelease(), id: 99 };
    a.clearEditState();
    a.selectRelease(otherRelease);
    assert.deepStrictEqual(positions(a), ['A1', 'A2', 'B3']);
    // a merge forgets it, and so does its Undo of the split
    a.clearEditState();
    a.selectRelease(mkRelease());
    a.setIndexUnfolded(a.indexTracks[0], false);
    a.clearEditState();
    a.selectRelease(mkRelease());
    assert.deepStrictEqual(positions(a), ['A1', 'A2', 'B3'], 'merged: the next pick is whole again');
    a.setIndexUnfolded(a.indexTracks[0], true);
    click(a);   // Undo the split
    a.clearEditState();
    a.selectRelease(mkRelease());
    assert.deepStrictEqual(positions(a), ['A1', 'A2', 'B3'], 'an undone split is forgotten');
    a.setIndexUnfolded(a.indexTracks[0], true);
    a.setIndexUnfolded(a.indexTracks[0], false);
    click(a);   // Undo the merge: split again
    a.clearEditState();
    a.selectRelease(mkRelease());
    assert.deepStrictEqual(positions(a), ['A1', 'A2', 'A3', 'B1', 'B2', 'B3'], 'an undone merge is remembered as split');

    // ---- the auto-split's Undo keeps the work as one track for that pick, through the button's path ----
    a = mk();
    a.loadAlbumDescription = () => {};
    a.setIndexUnfolded(a.indexTracks[0], true);
    a.clearEditState();
    a.selectRelease(mkRelease());
    assert.strictEqual(a.indexTracks[0].unfolded, true);
    a.runToastAction(a.toasts.find(toast => /into parts, as /.test(toast.message)).id);
    assert.deepStrictEqual(positions(a), ['A1', 'A2', 'B3'], 'Undo keeps it as one track');

    // ---- the auto-split sides are suggested from the SPLIT tracks: a work over the whole record ----
    const wholeRecord = () => ({ id: 31, artist: 'X', title: 'Whole', tracks: [{ position: 'A1', title: WORK, duration: '14:00',
        parts: [['A1', 'I', '2:00'], ['A2', 'II', '2:00'], ['B1', 'III', '5:00'], ['B2', 'IV', '5:00']]
            .map(([position, title, duration]) => ({ position, title, duration })) }] });
    a = mk();
    a.loadAlbumDescription = () => {};
    a.selectedRelease = wholeRecord();
    a.selectedSides = ['A'];
    a.setIndexUnfolded(a.indexTracks[0], true);
    a.clearEditState();
    a.currentFile = { id: 'f2', filename: 'two.wav', duration: 620, musicDuration: 600 };   // side B is 10 minutes
    a.selectRelease(wholeRecord());
    assert.deepStrictEqual([...a.selectedSides], ['B'], 'side B suggested by its length');
    assert.deepStrictEqual(a.targetTracks.map(track => track.position), ['B1', 'B2'], 'side B audio maps to movements III and IV');

    // ---- the prefix choice travels with the remembered split ----
    a = mk();
    a.loadAlbumDescription = () => {};
    a.setIndexUnfolded(a.indexTracks[0], true);
    a.prefixPartTitles = false;
    a.rememberSplits();   // the checkbox's @change
    a.clearEditState();
    a.selectRelease(mkRelease());
    assert.strictEqual(a.prefixPartTitles, false, 'bare part titles on the other recording too');
    assert.strictEqual(a.partDisplayTitle(a.selectedRelease.tracks[2]), 'II. Largo');
    a.setIndexUnfolded(a.indexTracks[0], false);   // merged: the split and its prefix choice are forgotten
    a.clearEditState();
    a.selectRelease(mkRelease());
    assert.strictEqual(a.prefixPartTitles, true, 'a release without a remembered split starts with the prefix');

    // ---- memory follows snapshot Undos too ----
    a = mk();
    a.loadAlbumDescription = () => {};
    const wholeSnapshot = a.snapshotEdits();
    a.setIndexUnfolded(a.indexTracks[0], true);
    const splitSnapshot = a.snapshotEdits();
    a.restoreEdits(wholeSnapshot);   // e.g. the Undo of a re-analyze that put the unsplit release back
    a.clearEditState();
    a.selectRelease(mkRelease());
    assert.deepStrictEqual(positions(a), ['A1', 'A2', 'B3'], 'restored whole: the next pick is whole');
    a.restoreEdits(splitSnapshot);
    a.clearEditState();
    a.selectRelease(mkRelease());
    assert.deepStrictEqual(positions(a), ['A1', 'A2', 'A3', 'B1', 'B2', 'B3'], 'restored split: the next pick is split');

    // ---- only the split work is split again, and the passed release is never mutated ----
    const twoWorks = () => ({ id: 41, artist: 'X', title: 'Two', tracks: [
        { position: 'A1', title: 'Suite One', duration: '', parts: [['A1', 'a'], ['A2', 'b']].map(([position, title]) => ({ position, title, duration: '' })) },
        { position: 'B1', title: 'Suite Two', duration: '', parts: [['B1', 'c'], ['B2', 'd']].map(([position, title]) => ({ position, title, duration: '' })) }] });
    a = mk();
    a.loadAlbumDescription = () => {};
    a.selectedRelease = twoWorks();
    a.selectedSides = ['A', 'B'];
    a.setIndexUnfolded(a.indexTracks[1], true);   // only the second work
    a.clearEditState();
    const picked = twoWorks();
    const pickedJson = JSON.stringify(picked);
    a.selectRelease(picked);
    assert.strictEqual(JSON.stringify(picked), pickedJson, 'the passed release is not mutated');
    assert.notStrictEqual(a.selectedRelease, picked);
    assert.deepStrictEqual(a.indexTracks.map(entry => [entry.title, entry.unfolded]), [['Suite One', false], ['Suite Two', true]]);

    // ---- the auto-split's Undo merges EVERY auto-split work in one edit, even with a pending redetect ----
    const twoRemembered = () => {
        const app = mk();
        app.loadAlbumDescription = () => {};
        app.selectedRelease = twoWorks();
        app.selectedSides = ['A', 'B'];
        app.setIndexUnfolded(app.indexTracks[0], true);
        app.analyzing = false;
        app.setIndexUnfolded(app.indexTracks[1], true);
        app.analyzing = false;
        app.currentFileId = 'f2';
        app.uploadedFiles.push({ id: 'f2', filename: 'two.wav' });
        app.currentFile = app.uploadedFiles[1];
        app.clearEditState();
        app.toasts = [];
        // Like the real redetectForTargets: it marks the recording as analyzing at once, and stays pending
        app.redetects = 0;
        app.redetectForTargets = function () { this.redetects++; this.analyzing = true; return new Promise(() => {}); };
        app.selectRelease(twoWorks());
        app.analyzing = false;   // the pick's own detection is over
        return app;
    };
    a = twoRemembered();
    assert.deepStrictEqual(a.indexTracks.map(entry => entry.unfolded), [true, true]);
    assert.strictEqual(a.toasts.filter(toast => /as on your other recording/.test(toast.message))[0].message,
        'Split Suite One, Suite Two into parts, as on your other recording.');
    a.redetects = 0;
    a.runToastAction(a.toasts.find(toast => /as on your other recording/.test(toast.message)).id);
    assert.deepStrictEqual(a.indexTracks.map(entry => entry.unfolded), [false, false], 'both works are whole again');
    assert.deepStrictEqual(positions(a), ['A1', 'B1']);
    assert.strictEqual(a.redetects, 1, 'one re-detection');
    assert.deepStrictEqual(a._splitMemory, {}, 'the memory forgets both');
    assert.ok(!a.toasts.some(toast => /kept as one track/.test(toast.message)), 'no per-work toasts from this Undo');
    assert.deepStrictEqual(a.splitWorks, []);

    // ---- the cue names the other recording only when the split came from one ----
    a = mk();
    a.loadAlbumDescription = () => {};
    a.setIndexUnfolded(a.indexTracks[0], true);
    a.analyzing = false;
    a.toasts = [];
    a.changeRelease();
    a.selectRelease(mkRelease());   // the same recording picks the release again
    const sameRecordingToast = a.toasts.find(toast => /into parts, as /.test(toast.message));
    assert.strictEqual(sameRecordingToast.message, `Split ${WORK} into parts, as before.`);

    // ---- markup: the button is a real button with a visible focus ring and a clear label ----
    const html = fs.readFileSync(path.join(__dirname, '..', '..', 'backend', 'static', 'index.html'), 'utf8');
    const start = html.indexOf('data-testid="index-tracks"');
    assert.ok(start > 0, 'the index-track block exists');
    const block = html.slice(start, html.indexOf('<!-- Borrow track lengths', start));
    assert.ok(block.includes('<button type="button" @click="setIndexUnfolded('), 'a real button');
    assert.ok(block.includes("'Keep as one track' : 'Split into parts'"), 'its label says what it does');
    assert.ok(block.includes('focus-visible:ring-[#1E1E1E]'), 'visible focus ring');
    assert.ok(block.includes('`Keep ${entry.title} as one track`') && block.includes('`Split ${entry.title} into parts`'),
        'each work\'s button names the work for screen readers');
    assert.ok(block.includes('Prefix part titles with the work title'));
    assert.ok(/id="prefix-part-titles"[^>]*@change="rememberSplits\(\)"/.test(block), 'the box saves the choice with the split');

    finished = true;
    console.log('unfold index ok');
})().catch(error => { console.error = realConsoleError; console.error(error); process.exit(1); });
