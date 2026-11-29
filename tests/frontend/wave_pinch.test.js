// Trackpad pinch in WebKit (gesture events), Ctrl + wheel anywhere over the waveform area, and
// a horizontal swipe stopping the playhead-follow.  Fakes: the scroller is a plain object with
// WaveSurfer's scroller geometry; `document.getElementById('waveform-area')`, the scroller and the
// document only store listeners (with their options), so the test fires them directly, as the DOM
// would after bubbling. `#waveform` answers `contains` for targets marked `inWaveform`.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const source = fs.readFileSync(path.join(__dirname, '../../backend/static/app.js'), 'utf8');
const vinylApp = new Function(source + ';return vinylApp;')();
const MAX_ZOOM = Number(/const MAX_ZOOM_PX_PER_SEC = (\d+)/.exec(source)[1]);

const DURATION = 100;   // seconds
const listenerHost = (extra = {}) => ({ listeners: [],
    addEventListener(type, fn, options) { this.listeners.push({ type, fn, options }); },
    removeEventListener(type, fn) { this.listeners = this.listeners.filter(l => !(l.type === type && l.fn === fn)); },
    fire(type, event) { this.listeners.filter(l => l.type === type).forEach(l => l.fn(event)); return event; }, ...extra });
function setup({ clientWidth = 1000, scrollWidth = 5000, scrollLeft = 0 } = {}) {
    const area = listenerHost();
    const waveformEl = { offsetWidth: clientWidth, contains: target => !target || !!target.inWaveform };
    const doc = listenerHost({ getElementById: id => (id === 'waveform-area' ? area : id === 'waveform' ? waveformEl : null) });
    global.document = doc;
    const scroller = listenerHost({ clientWidth, scrollWidth, scrollLeft, getBoundingClientRect: () => ({ left: 100 }) });
    const handlers = {};
    const waveform = { zoomCalls: [], options: { autoScroll: true }, on(ev, fn) { (handlers[ev] ||= []).push(fn); },
        destroy() { (handlers.destroy || []).forEach(fn => fn()); },
        getWrapper: () => ({ parentElement: scroller }), getDuration: () => DURATION,
        // WaveSurfer renders Math.ceil(duration * px) wide, so the zoom read back is never exactly the one set
        zoom(px) { this.zoomCalls.push(px); scroller.scrollWidth = Math.max(clientWidth, Math.ceil(px * DURATION)); } };
    const app = vinylApp();
    app.waveform = waveform;
    app.bindWaveScrollbar(waveform);
    return { app, scroller, waveform, area, doc };
}
const event = (init = {}) => ({ prevented: false, preventDefault() { this.prevented = true; }, ...init });
const wheel = (init = {}) => event({ ctrlKey: true, metaKey: false, shiftKey: false, deltaX: 0, deltaY: -100, deltaMode: 0, clientX: 600, ...init });
const gesture = (scale, clientX = 600) => event({ scale, clientX });
const closeTo = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-6, `${message}: ${actual} != ${expected}`);

// Pinch: gesturestart remembers the zoom, gesturechange scales it around the pointer
let t = setup({ scrollWidth: 5000, scrollLeft: 1500 });   // 50 px/s
const start = t.area.fire('gesturestart', gesture(1));
assert.strictEqual(start.prevented, true, 'gesturestart stops Safari page zoom');
const momentBefore = (t.scroller.scrollLeft + 300) / 50;   // pointer at clientX 400 -> 300 px into the scroller
const change = t.area.fire('gesturechange', gesture(2, 400));
assert.strictEqual(change.prevented, true, 'gesturechange is ours');
closeTo(t.waveform.zoomCalls[0], 100, 'scale 2 doubles the starting px/s');
closeTo((t.scroller.scrollLeft + 300) / (t.scroller.scrollWidth / DURATION), momentBefore, 'zoom anchored at the pointer');
assert.strictEqual(t.waveform.options.autoScroll, false, 'pinching stops following the playhead');
// scale is cumulative since gesturestart: 3 means 3x the START zoom, not 3x the current one
t.area.fire('gesturechange', gesture(3, 400));
closeTo(t.waveform.zoomCalls[1], 150, 'scale is relative to the zoom at gesturestart');

// Clamps and negligible steps
t = setup({ scrollWidth: 5000 });
t.area.fire('gesturestart', gesture(1));
t.area.fire('gesturechange', gesture(1000));
closeTo(t.waveform.zoomCalls.at(-1), MAX_ZOOM, 'clamped at the maximum zoom');
t.area.fire('gesturechange', gesture(0.0001));
closeTo(t.waveform.zoomCalls.at(-1), 1000 / DURATION, 'clamped at fit-to-width');
t = setup();
t.area.fire('gesturestart', gesture(1));
t.area.fire('gesturechange', gesture(1.0000001));
assert.strictEqual(t.waveform.zoomCalls.length, 0, 'a negligible scale does not re-zoom');
assert.strictEqual(t.waveform.options.autoScroll, true, 'and does not stop following');

// A pinch begun before the duration is known is ignored, also once it is known (no snap to fit)
t = setup();
const realDuration = t.waveform.getDuration;
t.waveform.getDuration = () => 0;
assert.strictEqual(t.area.fire('gesturestart', gesture(1)).prevented, true, 'still no page zoom');
t.waveform.getDuration = realDuration;
t.area.fire('gesturechange', gesture(1.5));
assert.strictEqual(t.waveform.zoomCalls.length, 0, 'the early pinch does not zoom');
assert.ok(t.area.fire('wheel', wheel()).prevented && t.waveform.zoomCalls.length === 1, 'and does not swallow Ctrl + wheel');

// Ctrl + wheel during a gesture is swallowed (one pinch must not zoom twice); after gestureend it zooms
t = setup();
t.area.fire('gesturestart', gesture(1));
const during = t.area.fire('wheel', wheel());
assert.strictEqual(during.prevented, true, 'Ctrl + wheel during a gesture still blocks the page zoom');
assert.strictEqual(t.waveform.zoomCalls.length, 0, 'but does not zoom');
t.doc.fire('gestureend', gesture(1));   // heard on the document: a pinch may end outside the area
const after = t.area.fire('wheel', wheel());
assert.strictEqual(after.prevented, true);
assert.strictEqual(t.waveform.zoomCalls.length, 1, 'Ctrl + wheel zooms again once the gesture ended');
// a gesturechange without a gesturestart (ended) does nothing
t.area.fire('gesturechange', gesture(2));
assert.strictEqual(t.waveform.zoomCalls.length, 1, 'no zoom outside a gesture');

// Ctrl + wheel is always prevented over the area, even when the zoom is a no-op (page never zooms)
t = setup();
const noop = t.area.fire('wheel', wheel({ deltaY: 0 }));
assert.strictEqual(noop.prevented, true, 'a no-op zoom still blocks the page zoom');
assert.strictEqual(t.waveform.zoomCalls.length, 0);
// (that the scrollbar and overlay sit inside the area, so their events reach this listener, is the markup check below)

// The gesture is also heard on the scroller (inside WaveSurfer's shadow root, in case WebKit's gesture events
// are not composed); one that bubbles from there to the area zooms once
t = setup();
const shared = t.scroller.fire('gesturestart', gesture(1));
t.area.fire('gesturestart', shared);
assert.strictEqual(shared.prevented, true);
const sharedChange = t.scroller.fire('gesturechange', gesture(2.0001, 400));   // a scale whose width rounds up
t.area.fire('gesturechange', sharedChange);
assert.strictEqual(t.waveform.zoomCalls.length, 1, 'one gesture event zooms once');
closeTo(t.waveform.zoomCalls[0], 100.005, 'from the scroller too');
// A gesture event without clientX anchors at the view centre instead of jumping to the start
t = setup({ scrollWidth: 5000, scrollLeft: 1500 });
const centreMoment = (1500 + 500) / 50;
t.area.fire('gesturestart', gesture(1));
t.area.fire('gesturechange', event({ scale: 2 }));   // no clientX at all
assert.ok(Number.isFinite(t.scroller.scrollLeft), 'scrollLeft stays a number');
closeTo((t.scroller.scrollLeft + 500) / (t.scroller.scrollWidth / DURATION), centreMoment, 'anchored at the view centre');
// Listener options: wheel and gesture listeners must be non-passive (they preventDefault); gestureend on the
// document in the capture phase
t = setup();
for (const host of [t.area, t.scroller]) {
    for (const l of host.listeners.filter(l => ['gesturestart', 'gesturechange', 'wheel'].includes(l.type))) {
        assert.strictEqual(l.options?.passive, false, `${l.type} is not passive`);
    }
}
assert.deepStrictEqual(t.doc.listeners.map(l => [l.type, l.options]), [['gestureend', true]]);

// Horizontal swipe stops following; vertical and non-scrollable leave it alone; never prevented
t = setup();
t.app.waveScrollable = true;
let swipe = t.area.fire('wheel', wheel({ ctrlKey: false, deltaX: 30, deltaY: 3, target: { inWaveform: true } }));
assert.strictEqual(t.waveform.options.autoScroll, false, 'horizontal swipe stops following');
assert.strictEqual(swipe.prevented, false, 'the browser still scrolls');
t = setup(); t.app.waveScrollable = true;
swipe = t.area.fire('wheel', wheel({ ctrlKey: false, deltaX: 2, deltaY: 40 }));
assert.strictEqual(t.waveform.options.autoScroll, true, 'vertical wheel does not change following');
assert.strictEqual(swipe.prevented, false);
t = setup(); t.app.waveScrollable = true;
t.area.fire('wheel', wheel({ ctrlKey: false, shiftKey: true, deltaX: 0, deltaY: 40 }));
assert.strictEqual(t.waveform.options.autoScroll, false, 'Shift + wheel is horizontal scrolling');
t = setup(); t.app.waveScrollable = true;
t.area.fire('wheel', wheel({ ctrlKey: false, deltaX: 30, deltaY: 0, target: { inWaveform: false } }));
assert.strictEqual(t.waveform.options.autoScroll, true, 'a swipe over the scrollbar or overlay scrolls nothing: unchanged');
t = setup(); t.app.waveScrollable = false;
t.area.fire('wheel', wheel({ ctrlKey: false, deltaX: 30, deltaY: 0 }));
assert.strictEqual(t.waveform.options.autoScroll, true, 'nothing to scroll: unchanged');

// Stale waveform: nothing happens and nothing is prevented; destroy removes every listener
t = setup();
t.app.waveScrollable = true;
t.app.waveform = {};
for (const [type, ev] of [['gesturestart', gesture(1)], ['gesturechange', gesture(2)], ['wheel', wheel()], ['wheel', wheel({ ctrlKey: false, deltaX: 9 })]]) {
    assert.strictEqual(t.area.fire(type, ev).prevented, false, `stale waveform ignores ${type}`);
}
assert.strictEqual(t.waveform.zoomCalls.length, 0);
assert.strictEqual(t.waveform.options.autoScroll, true);
t.app.waveform = t.waveform;
assert.deepStrictEqual(t.area.listeners.map(l => l.type).sort(), ['gesturechange', 'gestureend', 'gesturestart', 'wheel']);
assert.deepStrictEqual(t.scroller.listeners.map(l => l.type).sort(), ['gesturechange', 'gestureend', 'gesturestart', 'scroll']);
t.waveform.destroy();
assert.strictEqual(t.area.listeners.length + t.scroller.listeners.length + t.doc.listeners.length, 0,
    'all listeners removed on destroy');

// Markup: one wrapper holds the waveform, the scrollbar and the loading overlay
const html = fs.readFileSync(path.join(__dirname, '../../backend/static/index.html'), 'utf8');
const areaStart = html.indexOf('id="waveform-area"');
assert.ok(areaStart > 0, 'the waveform area has an id');
// The area's own markup: from its opening tag to the </div> that closes it (comments carry no tags)
const areaOpenEnd = html.indexOf('>', areaStart) + 1;
let depth = 1, areaEnd = areaOpenEnd;
for (const tag = /<div\b|<\/div>/g; depth > 0;) {
    tag.lastIndex = areaEnd;
    const found = tag.exec(html);
    assert.ok(found, 'the waveform area is closed');
    depth += found[0] === '</div>' ? -1 : 1;
    areaEnd = found.index + found[0].length;
}
const areaHtml = html.slice(areaStart, areaEnd);
for (const marker of ['id="waveform"', 'data-testid="wave-scrollbar"', 'data-testid="waveform-loading"']) {
    assert.ok(areaHtml.includes(marker), `${marker} is inside the waveform area`);
}
console.log('wave pinch OK');
