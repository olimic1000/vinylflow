// Touching cuts move together (applyTrackBounds), but when a touching neighbour followed a shrinking
// edge, an info toast offers "Leave a gap": the only way to separate tracks whose cuts touch.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vinylApp = new Function(fs.readFileSync(path.join(__dirname, '../../backend/static/app.js'), 'utf8') + ';return vinylApp;')();
const trk = (n, s, e) => ({ number: n, start: s, end: e, duration: e - s, ignored: false, editing: false });
// The real notify/dismissToast/runToastAction run (their timers are unref'd in Node); only the
// waveform region sync is faked, recording which tracks were pushed onto their regions.
function app(tracks, recordingLength = 1000) {
    const a = vinylApp();
    a.detectedTracks = tracks;
    a.playDuration = recordingLength;
    a.currentFileId = 'file-1';
    a.synced = [];
    a.syncRegion = track => { if (track) a.synced.push(track.number); };
    return a;
}
const cuts = a => a.detectedTracks.map(t => [t.start, t.end]);
const gapToasts = a => a.toasts.filter(t => t.action && t.action.label === 'Leave a gap');
const leaveGap = a => { const [toast] = gapToasts(a); assert.ok(toast, 'a Leave a gap toast'); a.runToastAction(toast.id); };

// Typed End moved left: track 2 follows, the toast offers the gap; taking it puts track 2's start back
let a = app([trk(1, 2, 200), trk(2, 200, 400), trk(3, 400, 600)]);
assert.ok(a.updateTrackEnd(0, '190', { value: '' }));
assert.deepStrictEqual(cuts(a), [[2, 190], [190, 400], [400, 600]]);
assert.strictEqual(gapToasts(a).length, 1);
assert.strictEqual(gapToasts(a)[0].type, 'info');
assert.strictEqual(gapToasts(a)[0].message, 'Track 2 now starts at 3:10 too: touching cuts move together.');
a.boundariesEdited = false;
a.synced = [];
leaveGap(a);
assert.deepStrictEqual(cuts(a), [[2, 190], [200, 400], [400, 600]]);
assert.strictEqual(a.detectedTracks[1].duration, 200);
assert.strictEqual(a.boundariesEdited, true);
assert.deepStrictEqual(a.synced, [2]);
assert.strictEqual(gapToasts(a).length, 0);

// Region drag of a start to the right: the previous track's end followed; the gap restores it
a = app([trk(1, 2, 200), trk(2, 200, 400)]);
a.updateTrackFromRegion({ id: 'track-2', start: 210, end: 400 });
assert.deepStrictEqual(cuts(a), [[2, 210], [210, 400]]);
assert.strictEqual(gapToasts(a)[0].message, 'Track 1 now ends at 3:30 too: touching cuts move together.');
leaveGap(a);
assert.deepStrictEqual(cuts(a), [[2, 200], [210, 400]]);
assert.strictEqual(a.detectedTracks[0].duration, 198);

// Typed Length shorter: same offer
a = app([trk(1, 10, 235), trk(2, 235, 470)]);
assert.ok(a.setTrackLength(0, '3:00'));
assert.deepStrictEqual(cuts(a), [[10, 190], [190, 470]]);
leaveGap(a);
assert.deepStrictEqual(cuts(a), [[10, 190], [235, 470]]);

// Whole-region drag left: track 3 followed the trailing end (track 1 was pushed, nothing to offer there)
a = app([trk(1, 0, 100), trk(2, 100, 200), trk(3, 200, 300)]);
a.updateTrackFromRegion({ id: 'track-2', start: 90, end: 190 });
assert.deepStrictEqual(cuts(a), [[0, 90], [90, 190], [190, 300]]);
assert.strictEqual(gapToasts(a).length, 1);
leaveGap(a);
assert.deepStrictEqual(cuts(a), [[0, 90], [90, 190], [200, 300]]);

// No offer when the neighbour was only pushed (the edge grew), or when there was a gap already
a = app([trk(1, 2, 200), trk(2, 200, 400)]);
a.updateTrackFromRegion({ id: 'track-1', start: 2, end: 210 });
assert.deepStrictEqual(cuts(a), [[2, 210], [210, 400]]);
assert.strictEqual(gapToasts(a).length, 0);
a = app([trk(1, 2, 200), trk(2, 205, 400)]);
assert.ok(a.updateTrackEnd(0, '190', { value: '' }));
assert.strictEqual(gapToasts(a).length, 0);

// A newer follow replaces the older offer instead of stacking toasts that are never evicted
a = app([trk(1, 2, 200), trk(2, 200, 400), trk(3, 400, 600)]);
a.updateTrackEnd(0, '190', { value: '' });
a.updateTrackEnd(1, '390', { value: '' });
assert.strictEqual(gapToasts(a).length, 1);
assert.strictEqual(gapToasts(a)[0].message, 'Track 3 now starts at 6:30 too: touching cuts move together.');

// Stale offers do nothing: the neighbour's cut moved since, the track's edge moved since,
// the tracks were replaced, another recording is open, or this one is being exported
const stale = [
    b => { b.detectedTracks[1].start = 195; b.detectedTracks[1].duration = 205; },
    b => { b.detectedTracks[0].end = 185; },
    b => { b.detectedTracks = b.detectedTracks.map(t => ({ ...t })); },
    b => { b.currentFileId = 'file-2'; },
    b => { b.isProcessing = true; b.uploadedFiles = [{ id: b.currentFileId, status: 'processing' }]; },
];
for (const change of stale) {
    a = app([trk(1, 2, 200), trk(2, 200, 400)]);
    a.updateTrackEnd(0, '190', { value: '' });
    change(a);
    const before = JSON.stringify(cuts(a));
    a.boundariesEdited = false;
    leaveGap(a);
    assert.strictEqual(JSON.stringify(cuts(a)), before);
    assert.strictEqual(a.boundariesEdited, false);
}

// Putting the cut back must not leave the neighbour under MIN_TRACK_LENGTH (its far end moved since)
a = app([trk(1, 2, 200), trk(2, 200, 400)]);
a.updateTrackEnd(0, '190', { value: '' });
a.detectedTracks[1].end = 200.5;
a.detectedTracks[1].duration = 10.5;
leaveGap(a);
assert.deepStrictEqual(cuts(a), [[2, 190], [190, 200.5]]);

console.log('touching cuts gap ok');
