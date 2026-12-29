/**
 * VinylFlow Frontend Application
 * Alpine.js application for managing vinyl digitization workflow
 */

// Custom and renamed tracks (must match CustomTrack in backend/api.py). A position is side letters + number,
// optionally a sub-index: A1, B12, B4a, B4.1, B4-2, B1.a; the same pattern as PART_POSITION_PATTERN in
// metadata_handler.py, so a rename never reaches the server as a 422.  Titles are <= 200 chars.
const POSITION_RE = /^[A-Z]+\d+(?:[.\-]?[a-z]+|[.\-]\d+)?$/;
const CUSTOM_TITLE_MAX = 200;
// A title may hold no control character (Unicode category Cc: tab, newline, NUL, DEL ...): the same rule as
// CustomTrack's title validator in backend/api.py, which answers 422 for one.
const CONTROL_CHARACTER_RE = /\p{Cc}/u;
const MAX_CUSTOM_TRACKS = 99;
// Value of the mapping dropdown's last option; it opens the custom-track form instead of mapping the row
const CUSTOM_TRACK_OPTION = 'custom';
// Toast stack cap: past it the oldest toast without an action makes room (an Undo is never evicted)
const MAX_TOASTS = 5;
// Most tracks one guided detection places; must match MAX_EXPECTED_TRACKS in backend/api.py
const MAX_GUIDED_TRACKS = 99;
// Release fetches one lookup for other pressings may spend at most (mirrors find_length_donor_report's max_fetches)
const DONOR_FETCH_BUDGET = 12;
// How long an Undo toast stays (ms)
const UNDO_TOAST_MS = 8000;
// Discogs results per search (one page; each card's tracklist loads separately)
const SEARCH_PAGE_SIZE = 12;
// Fetches per query, the first included; must match SEARCH_MAX_PAGES in backend/api.py.
const SEARCH_MAX_PAGES = 3;
// Tracklists fetched at once while the result cards fill in (the server rate-limits Discogs anyway)
const RELEASE_DETAIL_CONCURRENCY = 2;
// A side set "fits" the recording when its total length is within this fraction of the music length
const SIDE_FIT_TOLERANCE = 0.15;
// Candidates this close (as a fraction) to the best are ties; the full album / a whole disc wins them
const SIDE_FIT_TIE = 0.01;
// Dashed ghost markers on the waveform: where the Discogs lengths expect each break (not draggable).
// Opaque #9C2418; contrast (WCAG): 7.4:1 on the card (#FAF9F6), 5.1:1 at worst on a 30 % region tint
// over the card, and 3.3:1 at worst over a region tint on the unplayed bars (#93C5FD), so 3:1 for
// graphics holds there. Over the played bars (#1d4ed8) it is only 1.2-1.6:1; there the marker is told
// apart by its dashed line running above and between the bars, not by contrast with them.
// (#B02A1E gave only 2.8:1 over the pink and purple regions on the unplayed bars.)
const EXPECTED_MARKER_COLOR = '#9C2418';
// Shortest track a hand edit may leave (seconds)
const MIN_TRACK_LENGTH = 1;
// Focused elements that use Space themselves: the global Play/Pause shortcut leaves them alone.
// A BUTTON is not in the set: it keeps Space only when keyboard-focused (see onGlobalKeydown); the same
// holds for a SELECT and for the input types below, which are only in the set so that other inputs keep Space.
const SPACE_OWNING_TAGS = new Set(['INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY']);
// Input types that, like a button, hand Space to the player when they were focused by the mouse
const SPACE_POINTER_RELEASABLE_INPUT_TYPES = new Set(['checkbox', 'radio']);
// Set once the document listeners exist: init() can run twice on the page (Alpine and x-init), and
// bindGlobalListeners binds them only on the first call
let globalListenersBound = false;
// Tail of the panel's save requests (see saveExportDefault). Module-level, not on the Alpine
// object: Alpine proxies objects, and a proxied Promise throws on `.then`.
let exportDefaultSaveChain = Promise.resolve();
// Settings fields saveExportDefault mirrors from the server's reply into `config`.
const EXPORT_DEFAULT_CONFIG_FIELDS = ['rumble_filter', 'declick', 'hum_filter', 'hum_freq'];
// The hum notch covers the fundamental and this many harmonics (audio_processor.HUM_HARMONICS).
const HUM_NOTCH_HARMONICS = 6;
// Where the player volume (0-1) is remembered between sessions
// The server refuses an imported source that vanished (410) or changed since its import (409)
const SOURCE_REFUSED_STATUSES = new Set([409, 410]);
const PLAYER_VOLUME_STORAGE_KEY = 'vinylflow.playerVolume.v1';
const DEFAULT_PLAYER_VOLUME = 1;
// A dragged region that ends further than this from the requested edge was clamped (seconds)
const REGION_CLAMP_TOLERANCE_S = 0.01;
// "3.45" typed as a length is offered as m:ss only while its seconds are below this
const SECONDS_PER_MINUTE = 60;
// Cuts closer than this are "touching": the next track follows when the previous one's end moves (seconds)
const TOUCHING_CUTS_S = 0.05;
// "3.45" typed as a length: seconds by our parser, but almost always meant as m:ss.
// "3.5" too (3:05? 3:30? 3:50?), while "45.5" stays a valid length in seconds
const MINUTES_DOT_SECONDS_PATTERN = /^(\d{1,2}\.\d{2}|\d\.\d)$/;
// Detected-minus-Discogs length: within DELTA_GOOD_S is good, within DELTA_WARN_S a warning, else bad (seconds)
const DELTA_GOOD_S = 3;
const DELTA_WARN_S = 10;
// Cut-point audition (the row's start/end buttons) plays this far before and after the cut (seconds)
const AUDITION_PADDING_S = 3;

// Keep WaveSurfer objects out of Alpine's reactive proxies. Through a proxy,
// WaveSurfer's identity checks fail (a removed region compares proxy vs raw and
// stays in the plugin's list, so the next remove() throws and aborts the caller).
function markRaw(obj) {
    if (obj && typeof obj === 'object') {
        Object.defineProperty(obj, '__v_skip', { value: true, configurable: true });
    }
    return obj;
}

/** A search result card; tracks: null = tracklist not loaded yet (filled in progressively). */
function newSearchCard(result) {
    return { ...result, tracks: result.tracks ?? null, detailStatus: 'pending', opening: false };
}

// A Discogs id: 1-10 digits, no leading zero (so 0, m0 and release/0 are not references).
const DISCOGS_ID = '[1-9]\\d{0,9}';
const DISCOGS_BARE_RELEASE = new RegExp(`^\\[?r?(${DISCOGS_ID})\\]?$`, 'i');
const DISCOGS_BARE_MASTER = new RegExp(`^\\[?m(${DISCOGS_ID})\\]?$`, 'i');
// Website link: scheme and www./m. optional, any path prefix segments (language, sell, old
// Artist-Title slug), then release/<id> or master/<id> ending the input or followed by - / ? #.
const DISCOGS_WEB_LINK = new RegExp(
    `^(?:https?://)?(?:www\\.|m\\.)?discogs\\.com/(?:[^\\s/?#]+/)*(release|master)/(${DISCOGS_ID})(?:[-/?#]\\S*)?$`, 'i');
// API link: api.discogs.com/releases/<id> or /masters/<id>, ending the input or followed by / ? #.
const DISCOGS_API_LINK = new RegExp(
    `^(?:https?://)?api\\.discogs\\.com/(release|master)s/(${DISCOGS_ID})(?:[/?#]\\S*)?$`, 'i');

// Wheel zoom speed (also a Ctrl + wheel pinch; WebKit's gesture pinch follows its `scale`):
// zoom factor = exp(-deltaY * rate); one 100 px wheel notch ~ x1.35
const WHEEL_ZOOM_RATE = 0.003;
// Zoom limits in pixels per second (the lower limit is "fit to width", computed per recording)
const MAX_ZOOM_PX_PER_SEC = 500;
// Dragging a track wider than the view keeps its leading edge this far (fraction of the view) in from the screen edge
const DRAG_EDGE_MARGIN = 0.15;
// The scrollbar thumb is only redrawn when it moved by more than this fraction of the recording
const WAVE_VIEW_EPSILON = 1e-4;
// The drawn scrollbar thumb never gets narrower than this (index.html's CSS uses the same 24px)
const WAVE_THUMB_MIN_PX = 24;
// The waveform counts as zoomed in (scrollbar shown) when it is wider than the view by more than
// this many pixels: WaveSurfer sizes the wrapper with Math.ceil, so "fit" can be 1 px too wide
const WAVE_SCROLLABLE_MIN_OVERFLOW_PX = 1;
// A wheel step that would change the zoom by less than this fraction is dropped (a relative test:
// fit-to-width of a 90-minute recording is 0.17 px/s, so an absolute one swallowed slow pinches)
const WHEEL_ZOOM_MIN_RELATIVE_STEP = 1e-6;
// The initial zoom of a short recording stops here (px/s); longer ones open fitted to the width
const MAX_INITIAL_ZOOM_PX_PER_SEC = 200;

/**
 * Pixels per second that make the whole recording exactly fill the view: the zoom-out floor.
 * 0 when the view has no width yet (or the duration is unknown): WaveSurfer's zoom(0) then fills
 * its parent, so the waveform is fitted as soon as the view gets a width.
 */
function fitToWidthZoom(viewWidth, duration) {
    return duration > 0 && viewWidth > 0 ? viewWidth / duration : 0;
}

/**
 * Scrollbar thumb as fractions: its width is the visible span, its position runs 0..1 over the
 * distance the thumb can travel (start / (1 - span)), so the thumb reaches both bar ends even
 * where a minimum pixel width makes it wider than the true span.
 */
function waveThumbFractions(view) {
    const span = Math.max(0, Math.min(1, view.end - view.start));
    const position = span >= 1 ? 0 : Math.max(0, Math.min(1, view.start / (1 - span)));
    return { span, position };
}

/** The same thumb in pixels for a bar `barWidth` wide (what drawing and dragging both use). */
function waveThumbGeometry(view, barWidth) {
    const { span, position } = waveThumbFractions(view);
    const width = Math.min(barWidth, Math.max(WAVE_THUMB_MIN_PX, span * barWidth));
    return { width, left: position * (barWidth - width) };
}

/** Inverse of waveThumbGeometry: where the view starts (fraction) for a thumb at `left` px. */
function waveStartForThumbLeft(left, view, barWidth) {
    const { span } = waveThumbFractions(view);
    const travel = barWidth - waveThumbGeometry(view, barWidth).width;
    if (travel <= 0 || span >= 1) return 0;
    return Math.max(0, Math.min(1, left / travel)) * (1 - span);
}

/**
 * A Discogs release reference typed or pasted by the user: "2874426", "r2874426",
 * "[r2874426]", "m123" (master), or a link that is the whole input: discogs.com/release/<id>
 * or /master/<id> (optional http(s)://, www. or m.; any path before it such as /pt_BR/,
 * /sell/ or the old artist-slug form; a "-slug", "/", "?" or "#" may follow the id), or
 * api.discogs.com/releases/<id> / masters/<id>. Ids have at most 10 digits and are never 0;
 * anything else (other hosts, text around the link, longer ids) is null. One wrapping layer
 * (<>, quotes, parentheses) and trailing . , ; : ! ? ) are stripped first, for links pasted from prose.
 * Returns {id}, {master: id} for a master release (not one exact version), or null.
 */
function parseDiscogsRelease(text) {
    let s = String(text || '').trim();
    // Pasted from prose: drop one wrapping layer (<>, quotes, parentheses) and trailing punctuation.
    // Punctuation after the wrapper goes first ("…/release/5",), but not ")", which may close it.
    s = s.replace(/[.,;:!?]+$/, '');
    const wrapped = s.match(/^(?:<(.*)>|"(.*)"|'(.*)'|\((.*)\))$/s);
    if (wrapped) s = (wrapped[1] ?? wrapped[2] ?? wrapped[3] ?? wrapped[4]).trim();
    s = s.replace(/[.,;:!?)]+$/, '');
    let m = s.match(DISCOGS_BARE_RELEASE);
    if (m) return { id: Number(m[1]) };
    m = s.match(DISCOGS_BARE_MASTER);
    if (m) return { master: Number(m[1]) };
    m = s.match(DISCOGS_WEB_LINK) || s.match(DISCOGS_API_LINK);
    if (m) return m[1].toLowerCase() === 'release' ? { id: Number(m[2]) } : { master: Number(m[2]) };
    return null;
}

/** The remembered player volume, or the default when it is missing, invalid or storage is unavailable */
function readStoredPlayerVolume() {
    try {
        const stored = localStorage.getItem(PLAYER_VOLUME_STORAGE_KEY);
        if (stored === null || String(stored).trim() === '') return DEFAULT_PLAYER_VOLUME;
        const volume = Number(stored);
        return Number.isFinite(volume) && volume >= 0 && volume <= 1 ? volume : DEFAULT_PLAYER_VOLUME;
    } catch (error) {
        return DEFAULT_PLAYER_VOLUME;
    }
}

// Shown (muted) when the waveform plays the MP3 preview instead of the original WAV.
// Said when an Undo finds the release replaced by a later edit (discarding that edit would lose work)
const RELEASE_CHANGED_NOTICE = 'The release has changed since; this Undo no longer applies.';
const PREVIEW_AUDIO_NOTICE = "Playing the preview \u2014 this browser can't play the original WAV, so cut points may be up to ~50 ms less precise.";

// The share of peaks that must fit under full height: the 99.9th percentile, so a needle-drop thump
// or a few clicks (single loud 10 ms bins) do not make the music of a quiet side look low.
const PEAK_SCALE_PERCENTILE = 0.999;
// ...but never below this share of the loudest bin: a recording that is mostly digital silence has a
// ~0 percentile, which would stretch its few real peaks into a solid block.
const PEAK_SCALE_FLOOR_FRACTION = 1 / 8;

// ---- Click detection helpers (pure; exposed on the app object for tests) ----

/** Number of sorted click times t with start <= t < end (binary search). */
function countClicksInRange(times, start, end) {
    if (!Array.isArray(times) || !(end > start)) return 0;
    const lowerBound = (x) => {
        let lo = 0, hi = times.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (times[mid] < x) lo = mid + 1; else hi = mid;
        }
        return lo;
    };
    return lowerBound(end) - lowerBound(start);
}

/**
 * Bin click times into `bins` equal columns over [0, duration].
 * Returns an array of counts; times outside the range are ignored.
 */
function clickDensityBins(times, duration, bins) {
    const n = Math.max(0, Math.floor(bins) || 0);
    const out = new Array(n).fill(0);
    if (!n || !(duration > 0) || !Array.isArray(times)) return out;
    for (const t of times) {
        if (!(t >= 0 && t <= duration)) continue;
        out[Math.min(n - 1, Math.floor((t / duration) * n))]++;
    }
    return out;
}

/** Tick opacity for a bin: faint for a lone click, solid once 4+ share a column. */
function clickTickAlpha(count) {
    return count > 0 ? 0.3 + 0.7 * Math.min(1, count / 4) : 0;
}

// Density strip: a thin canvas overlaid on the bottom of the waveform wrapper.
const CLICK_STRIP_HEIGHT = 6;
const CLICK_STRIP_MAX_PX = 16384;   // browsers cap canvas width (~32k); CSS stretches it
const CLICK_STRIP_COLOR = '217, 64, 50';
const CLICK_POLL_INTERVAL_MS = 2000;   // scan status poll while running (WebSocket progress may be missed)

// A failed preview that the server is still preparing is polled this often, for at most this long
// (the encode of even a long album takes well under it), before the notice is left as it is.
const PREVIEW_POLL_INTERVAL_MS = 3000;
const PREVIEW_POLL_MAX_MS = 10 * 60 * 1000;

// The percentile is read from a histogram of |peak| over [0, loudest] with this many bins, so it is
// within loudest / PEAK_SCALE_HISTOGRAM_BINS (about 0.0015 % of the loudest peak) above the exact value.
const PEAK_SCALE_HISTOGRAM_BINS = 65536;

/**
 * Scale waveform peaks so the recording's 99.9th-percentile peak is full height (louder bins clip
 * at +-1). Replaces WaveSurfer's `normalize`, which scales each rendered canvas (one per screen
 * width when zoomed) to its own loudest bar and so stretches the surface noise of a gap to full
 * height. The percentile comes from a histogram (one pass for the loudest value, one to fill the
 * bins; each bin also remembers its loudest member), not from sorting a copy of the ~1.4 M peaks
 * of an album (that took ~370 ms for 4 h) and not from Math.max(...peaks), whose arguments would
 * overflow the stack.  The bin holding the percentile reports its own loudest member, so the
 * reference is exact when that bin's members are equal and otherwise lies between the exact
 * percentile and that plus loudest / PEAK_SCALE_HISTOGRAM_BINS.
 */
function scalePeaksToRecording(peaks) {
    if (!peaks.length) return peaks;
    let loudest = 0;
    for (let index = 0; index < peaks.length; index++) {
        const magnitude = Math.abs(peaks[index]);
        if (magnitude > loudest) loudest = magnitude;
    }
    if (!(loudest > 0)) return peaks;
    const binCounts = new Uint32Array(PEAK_SCALE_HISTOGRAM_BINS);
    const binLoudest = new Float64Array(PEAK_SCALE_HISTOGRAM_BINS);
    const binsPerUnit = PEAK_SCALE_HISTOGRAM_BINS / loudest;
    for (let index = 0; index < peaks.length; index++) {
        const magnitude = Math.abs(peaks[index]);
        const bin = Math.min(PEAK_SCALE_HISTOGRAM_BINS - 1, Math.floor(magnitude * binsPerUnit));
        binCounts[bin]++;
        if (magnitude > binLoudest[bin]) binLoudest[bin] = magnitude;
    }
    // The bin that holds the value at this rank (1-based) of the ascending magnitudes
    const percentileRank = Math.ceil(PEAK_SCALE_PERCENTILE * peaks.length);
    let seen = 0;
    let percentileBin = 0;
    while (percentileBin < PEAK_SCALE_HISTOGRAM_BINS - 1 && seen + binCounts[percentileBin] < percentileRank) {
        seen += binCounts[percentileBin++];
    }
    const reference = Math.max(binLoudest[percentileBin], loudest * PEAK_SCALE_FLOOR_FRACTION);
    return peaks.map(peak => Math.max(-1, Math.min(1, peak / reference)));
}

// What a media element's error code means, for the notice when WaveSurfer re-emits it without a message.
const MEDIA_ERROR_MESSAGES = {
    1: 'playback was aborted',
    2: 'a network error interrupted the audio download',
    3: 'the audio could not be decoded',
    4: 'the audio format is not supported',
};

function vinylApp() {
    return {
        // WebSocket connection
        ws: null,
        wsPingTimer: null,

        // UI State
        dragging: false,
        showSettings: false,
        settingsSnapshot: null,   // config as saved, taken when Settings opens; Cancel / Escape / click-away restore it
        uploadProgress: 0,
        uploadFinalizing: false,
        uploadNotice: '',
        analyzing: false,
        searchLoading: false,
        searchNotice: '',
        releaseIdInput: '',      // exact Discogs release: ID or pasted link
        releaseIdNotice: '',
        releaseIdLoading: false,
        trackCountMismatch: false,
        autoRetryAttempts: 0,
        maxAutoRetries: 3,

        // Files and Queue
        uploadedFiles: [],
        currentFileId: null,
        currentFile: null,

        // Import from folder (files read in place, no browser upload)
        importTab: 'upload',            // 'folder' | 'upload'
        importInfo: { enabled: false, dir: '', error: null, files: [] },
        importSelected: [],             // names ticked in the folder list
        importBusy: false,              // POST /api/import in flight
        importLoading: false,           // GET /api/import in flight
        desktopPicker: false,           // the pywebview bridge offers a native file dialog

        // Analysis
        detectedTracks: [],

        // Waveform
        isPlaying: false,       // follows the player's own play/pause events
        playTime: 0,
        playDuration: 0,
        playheadIdx: -1,        // index of the track under the playhead (-1 = gap / none)
        playerNotice: '',       // inline error when playback cannot start
        playerInfo: '',         // muted note: the waveform plays the MP3 preview, not the WAV
        _audioSource: null,     // {waveform, fileId, precise, peaks, duration, fellBack, settled} of the loaded audio
        _waveScroller: null,    // WaveSurfer's scrolling element, for the scrollbar (markRaw)
        _restoreZoom: null,     // zoom to re-apply when a preview-fallback reload becomes ready
        playerBuffering: false,
        _pendingSeek: null,     // a seek made before the media element knew its length
        _auditionStop: null,    // one-shot stop time (s) for cut-point auditions
        playerVolume: readStoredPlayerVolume(),   // 0-1, shared by the waveform and the fallback player
        fallbackAudioUrl: '',   // plain <audio> source while the waveform could not be built
        _spaceClaimedByPlayer: false,   // the last Space keydown toggled playback: cancel its keyup too
        _regionDragGuard: null, // document-level region-drag release guard, installed once (markRaw)
        // How the focused element got its focus.  Changes on every pointerdown and is read by no
        // template, so it lives in a markRaw holder: no reactive writes, no re-render.
        _pointerFocus: markRaw({ pending: false, byPointer: false, lastFocusIn: null, lastFocused: null }),
        // Click detection: per file id ->
        // { strength, requested, status: 'running'|'done'|'error', progress, times, scannedAt }
        clickScans: {},
        _clickPollTimers: {},
        _clickCanvas: null,
        _clickWrapper: null,

        waveform: null,
        waveformLoading: false,
        previewPollIntervalMs: PREVIEW_POLL_INTERVAL_MS,   // instance fields so tests can shorten them
        previewPollMaxMs: PREVIEW_POLL_MAX_MS,
        waveformRegions: null,
        currentZoom: 50,
        waveScrollable: false,            // wider than the view by more than a pixel: the scrollbar shows
        waveView: { start: 0, end: 1 },   // visible part of the waveform (fractions of the recording), for the scrollbar

        // Context Menu for waveform splits
        contextMenu: {
            show: false,
            x: 0,
            y: 0,
            time: 0
        },

        // Context Menu for region actions
        regionContextMenu: {
            show: false,
            x: 0,
            y: 0,
            trackNumber: null,
            isIgnored: false,
            time: 0  // Position for split functionality
        },

        // Discogs Search
        searchQuery: '',
        searchResults: [],
        searchedQuery: '',        // Query the shown results came from ("Load more" continues it, not the edited box)
        searchPage: 0,            // Discogs result pages fetched for it
        searchHasMore: false,     // Discogs has another page and the fetch limit allows it
        searchMoreLoading: false,
        searchMoreError: '',
        searchMoreNotice: '',     // After a Load more that added nothing: "No more results." (Load more gone) or "No new results on this page."
        onlyWithLengths: false,   // Result filter: hide releases without track lengths
        detailsSettled: false,    // True once every result's tracklist load finished or failed
        searchSeq: 0,             // Bumped by every search and file switch: stale replies are dropped
        _detailInflight: {},      // `${searchSeq}:${releaseId}` -> promise of a tracklist load in progress
        // Borrow lengths from other pressings: the lookup for one release; `_donorSeq` drops stale replies
        donors: { releaseId: null, status: 'idle', checked: 0, versions: null, budget: DONOR_FETCH_BUDGET, list: [], error: '' },
        _donorSeq: 0,
        // Split works by release id ({positions: umbrella positions, prefix: prefix choice, fileId: the recording that set it}): a second
        // recording of the same album starts split.  App memory only, never stored; updated by split /
        // merge, the prefix checkbox, their Undo and snapshot restores.
        _splitMemory: {},
        prefixPartTitles: true,   // title split index-track parts "Work: Part" in tags, file names and the UI
        _borrowCount: 0,          // Numbers each applied borrow, so its Undo can tell whether its copy is still selected
        _pendingPickId: null,     // Card clicked while its tracklist loads; a later pick clears it
        _releaseIdCall: 0,        // Bumped per "exact pressing" lookup; only the latest resets releaseIdLoading
        selectedRelease: null,
        trackMappingReversed: false,
        customMapping: [],   // detected track index -> index into selectedRelease.tracks (a side can be a subset)
        trackForm: null,     // Inline custom-track / rename form under a row: {fileId, idx, mode: 'add'|'edit', position, title, error}

        // Which side(s) of the selected release the recording covers (guided detection places that many tracks)
        selectedSides: [],        // Side keys ('A', 'B', '' = unlettered)
        suggestedSides: [],       // Sides auto-picked when the release was selected
        sidesSuggestionReason: '',   // 'length' | 'default' | 'single' | '' (how suggestedSides was chosen)
        sidesTouched: false,      // The user picked sides (chip or preset) since the release was selected

        // Guided detection and hand edits
        expectedBoundaries: [],   // Seconds where Discogs lengths put each break (ghost markers)
        maxGuidedTracks: MAX_GUIDED_TRACKS,   // for templates
        boundaryEditCount: 0,     // Bumped by every hand edit and Undo restore, so a guided reply started before one is discarded
        boundariesEdited: false,  // True once the user hand-edits boundaries (until detection replaces them)
        editBanner: false,        // Show "You've adjusted boundaries by hand" choice

        // Smart Rescan
        expectedTracks: null,
        rescanNotice: '',

        // Processing
        isProcessing: false,
        processingProgress: 0,
        processingMessage: '',
        successMessage: '',
        currentJobId: null,
        processPollTimer: null,
        lastProgressAt: null,

        // Output format
        outputFormat: 'flac',
        availableFormats: [],

        // Audio processing panel. The defaults persist via saveExportDefault and are sent with each export.
        rumbleFilter: false,   // 15 Hz high-pass
        declick: 'off',        // 'off' | 'light' | 'medium' | 'strong'
        humFilter: false,      // mains-hum notch (+ harmonics)
        humFreq: 60,           // 50 | 60
        // Hum detector (silent stretches only), per file id:
        // {status: 'loading'|'error'} or {status: 'done', detected: 50|60|null, level_dbfs, prominence_db, harmonics}
        humInfo: {},
        declickLevels: [
            { id: 'off', label: 'Off' }, { id: 'light', label: 'Light' },
            { id: 'medium', label: 'Medium' }, { id: 'strong', label: 'Strong' }
        ],

        // Toasts (see notify) and queue files removed but not yet deleted server-side
        toasts: [],
        _toastSeq: 0,
        _toastTimers: {},
        _gapToastId: null,     // the current "Leave a gap" offer (offerGapAfterFollow)
        pendingRemovals: {},   // fileId -> { file, order, wasCurrent, snapshot, search, committed, toastId }

        // Config
        config: {
            silence_threshold: -40,
            min_silence_duration: 1.5,
            track_numbering: 'sequential_disc_per_lp',
            min_track_length: 30,
            flac_compression: 8,
            output_dir: '',
            rumble_filter: false,
            declick: 'off',
            hum_filter: false,
            hum_freq: 60,
            bit_depth: 'source',    // FLAC/AIFF depth: 'source' (match the recording) or '24'
            hide_support_ask: false,
            album_description: false,  // Wikipedia lead paragraph in the Comment tag (off by default)
            check_updates: true,       // new-version banner (GET /api/update-check)
            dismissed_update: null     // the version whose banner was dismissed
        },

        // GET /api/update-check reply: {status, current, desktop, latest?, release_url?, download_url?}
        updateInfo: null,
        _updateCheckSeq: 0,   // the latest loadUpdateCheck call; older replies are dropped

        // Wikipedia description preview on the Release card (see loadAlbumDescription)
        albumDescription: { releaseId: null, status: 'idle', text: '', title: '', url: '' },
        albumDescriptionExpanded: false,   // "Show more" in the preview

        // Supported input file extensions
        supportedExtensions: ['.wav', '.aiff', '.aif'],

        // Status
        discogsConfigured: true,

        // Setup (first-run)
        setupRequired: false,
        setupLoading: false,
        setupError: null,
        setupToken: '',
        setupUserAgent: 'VinylFlow/1.0',

        /**
         * Document-level listeners for the Space shortcut and its pointer-focus tracking.  The page
         * calls init() twice (Alpine runs it, and index.html also has x-init="init()"), so this
         * method binds them only on the first call (module flag `globalListenersBound`).  The handlers
         * still tolerate seeing an event twice, as a safeguard.
         */
        bindGlobalListeners() {
            if (globalListenersBound) return;
            globalListenersBound = true;
            // Space toggles waveform play/pause
            document.addEventListener('keydown', (e) => this.onGlobalKeydown(e));
            document.addEventListener('keyup', (e) => this.onGlobalKeyup(e));
            // Capture phase, so no handler that stops propagation hides how focus arrived
            document.addEventListener('pointerdown', (e) => this.onPointerDown(e), true);
            document.addEventListener('pointerup', () => this.onPointerUp(), true);
            document.addEventListener('pointercancel', () => this.onPointerCancel(), true);
            document.addEventListener('focusin', (e) => this.onFocusIn(e), true);
        },

        /**
         * Initialize the application
         */
        async init() {
            // Suppress the native WebKit/WKWebView context menu globally.
            // WaveSurfer v7 renders inside a shadow DOM; by the time the
            // 'contextmenu' event bubbles to our container listener WKWebView
            // has already decided to show its native menu.  Calling
            // preventDefault() in the capture phase (before any shadow-DOM
            // handler fires) is the only reliable way to stop it.
            document.addEventListener('contextmenu', e => e.preventDefault(), true);

            this.bindGlobalListeners();

            // Files removed from the queue are deleted server-side only after
            // an undo window; flush them if the page goes away first.
            window.addEventListener('pagehide', () => {
                this.commitAllRemovals({ keepalive: true });
            });

            await this.loadConfig();
            this.loadUpdateCheck();   // not awaited: GitHub may be slow or unreachable
            await this.loadFormats();
            await this.checkStatus();
            this.connectWebSocket();

            // Import from folder: pywebview injects its bridge asynchronously
            this.detectDesktopPicker();
            window.addEventListener('pywebviewready', () => this.detectDesktopPicker());
            await this.loadImportList();
            this.chooseDefaultImportTab();

            this.$watch('currentFile', (file) => {
                if (file && !this.searchQuery) {
                    this.searchQuery = this.cleanFilename(file.filename);
                }
            });
        },

        /**
         * Load available output formats from API
         */
        async loadFormats() {
            try {
                const response = await fetch('/api/formats');
                const data = await response.json();
                this.availableFormats = data.formats;
            } catch (error) {
                console.error('Failed to load formats:', error);
                this.availableFormats = [
                    { id: 'flac', label: 'FLAC (Lossless)', extension: '.flac' },
                    { id: 'mp3', label: 'MP3 (320kbps)', extension: '.mp3' },
                    { id: 'aiff', label: 'AIFF (Lossless)', extension: '.aiff' },
                ];
            }
        },

        /**
         * Connect to WebSocket for real-time updates
         */
        connectWebSocket() {
            const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
            const wsUrl = `${protocol}//${window.location.host}/ws`;

            // Clear any previous ping timer — reconnects must not stack
            // one leaked interval per attempt.
            if (this.wsPingTimer) {
                clearInterval(this.wsPingTimer);
                this.wsPingTimer = null;
            }

            this.ws = new WebSocket(wsUrl);

            this.ws.onopen = () => {
                console.log('WebSocket connected');
            };

            this.ws.onmessage = (event) => {
                if (event.data === 'pong') return;

                try {
                    const data = JSON.parse(event.data);
                    this.handleWebSocketMessage(data);
                } catch (error) {
                    console.warn('Non-JSON WebSocket message:', event.data);
                }
            };

            this.ws.onerror = (error) => {
                console.error('WebSocket error:', error);
            };

            this.ws.onclose = () => {
                console.log('WebSocket disconnected, reconnecting...');
                setTimeout(() => this.connectWebSocket(), 3000);
            };

            this.wsPingTimer = setInterval(() => {
                if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                    this.ws.send('ping');
                }
            }, 30000);
        },

        /**
         * Handle WebSocket messages
         */
        handleWebSocketMessage(data) {
            console.log('WebSocket message:', data);

            switch (data.type) {
                case 'donor_progress':
                    if (this.donors.status === 'searching' && Number(data.release_id) === Number(this.donors.releaseId)) {
                        this.donors.checked = data.checked;
                        if (data.budget > 0) this.donors.budget = data.budget;
                    }
                    break;

                case 'scan_complete':
                    this.applyScan(data.file_id, data);
                    this.fetchHum(data.file_id);   // envelope ready: look for hum in the silent stretches
                    break;

                case 'click_scan_progress':
                case 'click_scan_complete':
                    this.onClickScanMessage(data);
                    break;

                case 'progress':
                    if (data.file_id === this.currentFileId) {
                        this.processingProgress = data.progress;
                        this.processingMessage = data.message;
                        this.lastProgressAt = Date.now();
                    }
                    break;

                case 'step_complete':
                    if (data.file_id === this.currentFileId) {
                        console.log(data.message);
                    }
                    break;

                case 'complete':
                    if (data.file_id === this.currentFileId) {
                        this.stopProcessPolling();
                        this.processingProgress = 1.0;
                        this.processingMessage = 'Complete!';
                        this.isProcessing = false;
                        this.successMessage = `✅ ${data.tracks.length} tracks saved to your VinylFlow/output folder\n\nTracks: ${data.tracks.join(', ')}`;

                        const file = this.uploadedFiles.find(f => f.id === data.file_id);
                        if (file) {
                            file.status = 'completed';
                            if (file.in_place) this.loadImportList();
                        }
                    }
                    break;

                case 'error':
                    // Detection broadcasts (analyze / rescan / guided) are `recoverable: true`, export
                    // failures `recoverable: false`.  Only an export failure may end the export state:
                    // another recording can be exporting while this one is being detected, and the
                    // detection code shows its own failure.
                    if (data.recoverable === true) break;
                    if (data.file_id === this.currentFileId) {
                        this.stopProcessPolling();
                        this.isProcessing = false;
                        this.processingMessage = `Error: ${data.message}`;
                        this.notify(`Processing error: ${data.message}`, { type: 'error' });

                        const file = this.uploadedFiles.find(f => f.id === data.file_id);
                        if (file) {
                            file.status = 'error';
                        }
                    }
                    break;
            }
        },

        /**
         * Load configuration from API
         */
        async loadConfig() {
            try {
                const response = await fetch('/api/config');
                const data = await response.json();
                this.config = data;
                // Settings may already be open (the reply was slow): Cancel must restore this, not the defaults.
                if (this.settingsSnapshot) this.settingsSnapshot = { ...data };
                this.syncPanelFromConfig(data);
            } catch (error) {
                console.error('Failed to load config:', error);
            }
        },

        /**
         * Check app configuration status
         */
        async checkStatus() {
            try {
                const response = await fetch('/api/status');
                const data = await response.json();
                this.discogsConfigured = data.discogs_configured;

                // Show setup modal if not configured
                if (!this.discogsConfigured) {
                    this.setupRequired = true;
                }
            } catch (error) {
                console.error('Failed to check status:', error);
            }
        },

        /**
         * Submit setup with Discogs token
         */
        async submitSetup() {
            this.setupLoading = true;
            this.setupError = null;

            try {
                const response = await fetch('/api/setup/discogs-token', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        token: this.setupToken,
                        user_agent: this.setupUserAgent
                    })
                });

                const data = await response.json();

                if (!response.ok) {
                    throw new Error(data.detail || 'Setup failed');
                }

                // Success!
                this.discogsConfigured = true;
                this.setupRequired = false;
                this.setupToken = '';

                this.notify(`Connected to Discogs as ${data.username}.`, { type: 'success' });

            } catch (error) {
                this.setupError = error.message;
            } finally {
                this.setupLoading = false;
            }
        },

        /** Open the Settings modal; its fields edit `config` in place, so remember what was saved. */
        openSettings() {
            this.settingsSnapshot = { ...this.config };
            this.showSettings = true;
        },

        /**
         * Close Settings without saving (Cancel, Escape, click-away). The modal edits `config`
         * directly and exports read it (album_description, the panel's mirror), so an unsaved
         * change must not outlive the modal: put the saved copy back. Called from window-level
         * handlers too, hence the guard when it is already closed.
         */
        closeSettings() {
            if (!this.showSettings) return;
            if (this.settingsSnapshot) this.config = this.settingsSnapshot;
            this.settingsSnapshot = null;
            this.showSettings = false;
        },

        /** Unknown / missing declick strengths read as 'off' */
        normDeclick(value) {
            return this.declickLevels.some(level => level.id === value) ? value : 'off';
        },

        /** Mirror the server's audio-processing defaults into the Export card's panel. */
        syncPanelFromConfig(data) {
            this.rumbleFilter = !!data.rumble_filter;
            this.declick = this.normDeclick(data.declick);
            this.humFilter = !!data.hum_filter;
            this.humFreq = this.normHumFreq(data.hum_freq);
        },

        /**
         * Save one audio-processing default right away (PUT /api/config with just that field)
         * and mirror the reply into `config`, so the Settings dialog shows the same value.
         * Also keeps the Settings snapshot current, so Cancel never undoes a panel change.
         */
        saveExportDefault(update) {
            // One PUT at a time: the server saves in click order and the last reply is mirrored
            // last, so quick clicks whose replies would swap can't leave `config` stale.
            const save = exportDefaultSaveChain.then(() => this.putExportDefault(update));
            exportDefaultSaveChain = save;
            return save;
        },

        /** One panel save (never rejects); see saveExportDefault, which serializes these. */
        async putExportDefault(update) {
            try {
                const response = await fetch('/api/config', {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(update)
                });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const data = await response.json();
                this.mirrorPanelToConfig(data);
            } catch (error) {
                console.error('Failed to save export default:', error);
                // Settings must show (and a later Save must re-send) what the panel shows, not the old default.
                this.mirrorPanelToConfig({
                    rumble_filter: this.rumbleFilter, declick: this.declick,
                    hum_filter: this.humFilter, hum_freq: this.humFreq
                });
                // The panel keeps what was chosen, so this export still uses it.
                this.notify("Couldn't save this as your default. This export still uses it.", { type: 'warning' });
            }
        },

        /**
         * Write the panel's values (the server's reply, or the panel's own on a failed save)
         * into `config` and the open Settings snapshot, if any. A field the reply lacks is left alone.
         */
        mirrorPanelToConfig(values) {
            for (const target of [this.config, this.settingsSnapshot]) {
                if (!target) continue;
                for (const field of EXPORT_DEFAULT_CONFIG_FIELDS) {
                    if (values[field] !== undefined) target[field] = values[field];
                }
            }
        },

        /** Toggle the rumble filter and remember it as the default */
        toggleRumble() {
            this.rumbleFilter = !this.rumbleFilter;
            this.saveExportDefault({ rumble_filter: this.rumbleFilter });
        },

        /** Set the click & pop removal strength and remember it as the default */
        setDeclick(level) {
            level = this.normDeclick(level);
            if (level === this.declick) return;
            this.declick = level;
            this.saveExportDefault({ declick: level });
            // A scan on screen follows the panel strength ("off" scans at medium).
            const scan = this.clickScans[this.currentFileId];
            if (scan && !this.clickScanMatchesPanel(scan)) this.scanClicks();
        },

        // ---- Click detection: scan, per-track counts, density strip --------------

        /** Pure helpers, also reachable from the Alpine object (and tests) */
        countClicksInRange(times, start, end) { return countClicksInRange(times, start, end); },
        clickDensityBins(times, duration, bins) { return clickDensityBins(times, duration, bins); },
        clickTickAlpha(count) { return clickTickAlpha(count); },

        /** Strength a scan runs at: the panel's, or Medium when the panel is Off */
        clickScanStrength() {
            return this.declick === 'off' ? 'medium' : this.declick;
        },

        /**
         * True when `scan` answers the panel's strength. Compared by the strength the panel ASKED
         * for (`requested`), never by the one the server ran: above 48 kHz Medium and Strong run as
         * Light (`effective_declick`), so `scan.strength` can differ from the panel for good and
         * comparing it would re-scan forever. Off and Medium share one scan, as on the server.
         */
        clickScanMatchesPanel(scan) {
            const asked = scan.requested !== undefined ? scan.requested : scan.strength;
            return (asked === 'off' ? 'medium' : asked) === this.clickScanStrength();
        },

        /** Effective click-removal strength of a track: its override, else the panel's */
        trackEffectiveDeclick(track) {
            return track && track.declick ? this.normDeclick(track.declick) : this.declick;
        },

        /** Label of the "Default" option in the per-track dropdown */
        declickDefaultLabel() {
            const lvl = this.declickLevels.find(l => l.id === this.declick);
            return `Default (${lvl ? lvl.label : 'Off'})`;
        },

        /** Set (or with '' clear) a track's own click-removal strength; refused while detecting or exporting */
        setTrackDeclick(idx, value) {
            if (this.analyzing || this.currentFileExporting) return;
            const t = this.detectedTracks[idx];
            if (!t) return;
            t.declick = value ? this.normDeclick(value) : null;
        },

        clickScanFor(fileId) { return this.clickScans[fileId || this.currentFileId] || null; },

        clickScanRunning() {
            const s = this.clickScanFor();
            return !!(s && s.status === 'running');
        },

        /** True once the current file has click times (a re-scan keeps showing the previous ones) */
        hasClickScan() {
            const s = this.clickScanFor();
            return !!(s && Array.isArray(s.times));
        },

        clickScanButtonText() {
            const s = this.clickScanFor();
            if (s && s.status === 'running') return `Scanning for clicks… ${Math.round((s.progress || 0) * 100)}%`;
            return this.hasClickScan() ? 'Rescan for clicks' : 'Scan for clicks';
        },

        /** One line under the Tracks header: what the scan used / found */
        clickScanNote() {
            const s = this.clickScanFor();
            if (!s) return '';
            if (s.status === 'error') return `Click scan failed: ${s.error || 'unknown error'}`;
            if (s.status !== 'done') return '';
            const n = s.times.length;
            const clicks = `${n} click${n === 1 ? '' : 's'} found`;
            // `s.strength` is what the scan really ran at (Medium and Strong run as Light above 48 kHz)
            if (s.requested === 'off') {
                const level = this.declickLevels.find(l => l.id === s.strength);
                return `${clicks} (scanned at ${level ? level.label : s.strength}; click removal is off)`;
            }
            return `${clicks} at ${s.strength}`;
        },

        /** Clicks inside the track's current [start, end); null before a scan */
        trackClicks(track) {
            if (!this.hasClickScan() || !track) return null;
            return countClicksInRange(this.clickScanFor().times, track.start, track.end);
        },

        clickCountText(track) {
            const n = this.trackClicks(track);
            return n === null ? '—' : String(n);
        },

        clickTooltip(track) {
            const n = this.trackClicks(track);
            if (n === null) return 'Not scanned yet. Use "Scan for clicks".';
            const minutes = (track.end - track.start) / 60;
            const perMin = minutes > 0 ? (n / minutes).toFixed(1) : '0.0';
            return `${n} click${n === 1 ? '' : 's'} (${perMin} per minute) — detected at ${this.clickScanFor().strength}`;
        },

        clickLegendVisible() { return this.hasClickScan() && !!this.waveform; },

        clickLegendText() {
            const s = this.clickScanFor();
            return s ? `Red ticks: detected clicks (${s.strength})` : '';
        },

        /** Start a scan for the current file at the panel's strength (button / strength change) */
        async scanClicks(fileId) {
            fileId = fileId || this.currentFileId;
            if (!fileId) return;
            const prev = this.clickScans[fileId];
            try {
                const res = await fetch(`/api/clicks/${fileId}`, {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ declick: this.declick }),
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok) throw new Error(data.detail || `Scan failed (${res.status})`);
                this.applyClickResponse(fileId, data, prev);
            } catch (err) {
                this.clickScans = { ...this.clickScans, [fileId]: {
                    ...(prev || {}), status: 'error', progress: 0, error: (err && err.message) || 'Scan failed',
                    times: prev && prev.times ? prev.times : null } };
                this.notifyError('Click scan failed', err);
            }
        },

        /** Silently pick up a scan cached on the server (e.g. after reselecting a file) */
        async loadCachedClicks(fileId) {
            if (!fileId || this.clickScans[fileId]) return;
            try {
                const res = await fetch(`/api/clicks/${fileId}?declick=${encodeURIComponent(this.declick)}`);
                if (!res.ok) return;
                const data = await res.json();
                if (data.status === 'done' || data.status === 'running') this.applyClickResponse(fileId, data, null);
            } catch (err) {
                console.warn('Click scan state unavailable:', err);
            }
        },

        /** Merge a POST/GET /api/clicks response into the per-file state */
        applyClickResponse(fileId, data, prev) {
            prev = prev || this.clickScans[fileId] || null;
            if (data.status === 'done') {
                this.stopClickPoll(fileId);
                this.clickScans = { ...this.clickScans, [fileId]: {
                    strength: data.strength, requested: data.requested, status: 'done', progress: 1,
                    times: data.times || [], scannedAt: data.scanned_at || null } };
                if (fileId === this.currentFileId) this.refreshClickStrip();
            } else if (data.status === 'running' || data.status === 'none') {
                // keep the previous result visible while a re-scan runs
                this.clickScans = { ...this.clickScans, [fileId]: {
                    strength: data.strength, requested: data.requested, status: 'running',
                    progress: data.progress || 0,
                    times: prev && prev.times ? prev.times : null, scannedAt: prev ? prev.scannedAt : null } };
                this.startClickPoll(fileId);
            } else if (data.status === 'error') {
                this.stopClickPoll(fileId);
                this.clickScans = { ...this.clickScans, [fileId]: {
                    ...(prev || {}), strength: data.strength, requested: data.requested, status: 'error',
                    progress: 0, error: data.error || 'Scan failed' } };
                this.notify(`Click scan failed: ${data.error || 'unknown error'}`, { type: 'error' });
            }
        },

        /** WebSocket click_scan_progress / click_scan_complete */
        onClickScanMessage(data) {
            const s = this.clickScans[data.file_id];
            if (!s || s.strength !== data.strength) return;
            if (data.type === 'click_scan_progress') {
                if (s.status === 'running') {
                    this.clickScans = { ...this.clickScans, [data.file_id]: { ...s, progress: data.progress || 0 } };
                }
            } else if (data.error) {
                this.applyClickResponse(data.file_id, { status: 'error', strength: s.strength,
                    requested: s.requested, error: data.error }, s);
            } else {
                this.fetchClickResult(data.file_id);
            }
        },

        async fetchClickResult(fileId) {
            const s = this.clickScans[fileId];
            try {
                const res = await fetch(`/api/clicks/${fileId}?declick=${encodeURIComponent(s ? s.requested : this.declick)}`);
                if (res.status === 404) {
                    // The recording was removed meanwhile: nothing left to poll for
                    this.stopClickPoll(fileId);
                    const { [fileId]: _gone, ...rest } = this.clickScans;
                    this.clickScans = rest;
                    return;
                }
                if (!res.ok) return;
                this.applyClickResponse(fileId, await res.json(), s);
            } catch (err) {
                console.warn('Click scan result unavailable:', err);
            }
        },

        /** Polling fallback in case the WebSocket drops mid-scan */
        startClickPoll(fileId) {
            if (this._clickPollTimers[fileId]) return;
            this._clickPollTimers[fileId] = setInterval(() => {
                const s = this.clickScans[fileId];
                if (!s || s.status !== 'running') { this.stopClickPoll(fileId); return; }
                this.fetchClickResult(fileId);
            }, CLICK_POLL_INTERVAL_MS);
        },

        stopClickPoll(fileId) {
            if (this._clickPollTimers[fileId]) {
                clearInterval(this._clickPollTimers[fileId]);
                delete this._clickPollTimers[fileId];
            }
        },

        /** Create the density canvas on the waveform wrapper if needed; returns it or null */
        ensureClickStrip() {
            if (!this.waveform || typeof this.waveform.getWrapper !== 'function') return null;
            const wrapper = this.waveform.getWrapper();
            if (!wrapper) return null;
            if (this._clickCanvas && this._clickWrapper === wrapper) return this._clickCanvas;
            this.removeClickStrip();
            const canvas = document.createElement('canvas');
            canvas.className = 'click-density-strip';
            canvas.setAttribute('aria-hidden', 'true');
            Object.assign(canvas.style, {
                // top 'auto': WaveSurfer's shadow-root CSS gives every canvas `top: 0`, which beats `bottom: 0`
                // when the height is fixed and would draw the strip at the top of the waveform
                position: 'absolute', left: '0', top: 'auto', bottom: '0', width: '100%',
                height: `${CLICK_STRIP_HEIGHT}px`, pointerEvents: 'none', zIndex: '9'
            });
            wrapper.appendChild(canvas);
            this._clickCanvas = canvas;
            this._clickWrapper = wrapper;
            return canvas;
        },

        /** (Re)draw the strip from the current file's click times; hides it when there are none */
        refreshClickStrip() {
            const times = this.hasClickScan() ? this.clickScanFor().times : null;
            if (!times || !times.length || !this.waveform) {
                if (this._clickCanvas) this.drawClickStrip(this._clickCanvas, [], 0, 0);
                return;
            }
            const canvas = this.ensureClickStrip();
            if (!canvas) return;
            const wrapper = this._clickWrapper;
            const width = Math.floor(wrapper.scrollWidth || wrapper.clientWidth || 0);
            this.drawClickStrip(canvas, times, this.waveform.getDuration(), width);
        },

        drawClickStrip(canvas, times, duration, widthPx) {
            const w = Math.max(0, Math.min(Math.floor(widthPx), CLICK_STRIP_MAX_PX));
            canvas.width = w || 1;
            canvas.height = CLICK_STRIP_HEIGHT;
            const ctx = canvas.getContext('2d');
            if (!ctx) return;
            ctx.clearRect(0, 0, canvas.width, CLICK_STRIP_HEIGHT);
            if (!w || !times.length) return;
            const bins = clickDensityBins(times, duration, w);
            for (let x = 0; x < bins.length; x++) {
                if (!bins[x]) continue;
                ctx.fillStyle = `rgba(${CLICK_STRIP_COLOR}, ${clickTickAlpha(bins[x]).toFixed(2)})`;
                ctx.fillRect(x, 0, 2, CLICK_STRIP_HEIGHT);
            }
        },

        removeClickStrip() {
            const canvas = this._clickCanvas;
            if (canvas) {
                if (typeof canvas.remove === 'function') canvas.remove();
                else if (canvas.parentNode) canvas.parentNode.removeChild(canvas);
            }
            this._clickCanvas = null;
            this._clickWrapper = null;
        },

        // ---- Hum removal ----------------------------------------------------

        /** The mains frequency the panel and Settings offer: 50, else 60 */
        normHumFreq(value) { return Number(value) === 50 ? 50 : 60; },

        /** "60, 120 \u2026 360 Hz" for the caution note under the Hum removal toggle */
        humNoteFreqs(freq) {
            const fundamental = this.normHumFreq(freq);
            return `${fundamental}, ${2 * fundamental} \u2026 ${HUM_NOTCH_HARMONICS * fundamental} Hz`;
        },

        /** Toggle hum removal and remember it as the default */
        toggleHum() {
            this.humFilter = !this.humFilter;
            this.saveExportDefault({ hum_filter: this.humFilter });
        },

        /** Choose the mains frequency (50 / 60 Hz) and remember it as the default */
        setHumFreq(freq) {
            freq = this.normHumFreq(freq);
            if (freq === this.humFreq) return;
            this.humFreq = freq;
            this.saveExportDefault({ hum_freq: freq });
        },

        /** Hum detection for a file (it analyses only the silent stretches); an error is retried on the next call */
        async fetchHum(fileId) {
            const known = this.humInfo[fileId];
            if (known && known.status !== 'error') return;
            this.humInfo = { ...this.humInfo, [fileId]: { status: 'loading' } };
            try {
                const res = await fetch(`/api/hum/${fileId}`);
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const data = (await res.json()) || {};
                this.humInfo = { ...this.humInfo, [fileId]: {
                    status: 'done', detected: data.detected || null, level_dbfs: data.level_dbfs,
                    prominence_db: data.prominence_db, harmonics: data.harmonics || [] } };
            } catch (error) {
                console.warn('Hum detection unavailable:', error);
                this.humInfo = { ...this.humInfo, [fileId]: { status: 'error' } };
            }
        },

        /**
         * The muted hint under the hum control: offers to turn hum removal on at the detected
         * frequency, or (already on at the other frequency) to switch.  null when there is nothing to say.
         */
        humSuggestion() {
            const info = this.humInfo[this.currentFileId];
            if (!info || info.status !== 'done' || !info.detected) return null;
            const freq = info.detected;
            if (!this.humFilter) {
                const level = Number.isFinite(info.level_dbfs) ? ` (\u2212${Math.abs(Math.round(info.level_dbfs))} dBFS)` : '';
                return { kind: 'on', freq, text: `Hum detected at ${freq} Hz${level}`, action: 'Turn on' };
            }
            if (this.humFreq !== freq) {
                return { kind: 'switch', freq, text: `Hum detected at ${freq} Hz, not ${this.humFreq} Hz`,
                         action: `Switch to ${freq} Hz` };
            }
            return null;
        },

        /** Apply the suggestion: hum removal on, at the detected frequency */
        applyHumSuggestion() {
            const suggestion = this.humSuggestion();
            if (!suggestion) return;
            this.humFilter = true;
            this.humFreq = suggestion.freq;
            this.saveExportDefault({ hum_filter: true, hum_freq: suggestion.freq });
        },

        /**
         * Save configuration to API
         */
        async saveConfig() {
            try {
                const response = await fetch('/api/config', {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(this.config)
                });
                // A refusal (e.g. 422 for a cleared field) has no settings in its body: keep the dialog open.
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const data = await response.json();
                this.config = data;
                this.syncPanelFromConfig(data);
                this.settingsSnapshot = null;   // saved: nothing to roll back
                this.showSettings = false;
                this.loadAlbumDescription();   // the setting may have just been switched on or off
                this.loadUpdateCheck();        // likewise "Tell me when a new version is out"
                this.notify('Settings saved.', { type: 'success' });
            } catch (error) {
                console.error('Failed to save config:', error);
                this.notify('Failed to save settings.', { type: 'error' });
            }
        },

        /** New-version banner: a newer release is out and it is not the one the user dismissed */
        get showUpdateBanner() {
            const u = this.updateInfo;
            return !!u && u.status === 'available' && !!u.latest && u.latest !== this.config.dismissed_update;
        },

        /** Ask the backend whether a newer VinylFlow is out; any failure just leaves the banner hidden */
        async loadUpdateCheck() {
            const seq = ++this._updateCheckSeq;
            try {
                const response = await fetch('/api/update-check');
                if (!response.ok) return;
                const data = await response.json();
                if (seq === this._updateCheckSeq) this.updateInfo = data;   // a later check (Settings saved) wins
            } catch (error) {
                console.error('Update check failed:', error);
            }
        },

        /**
         * "Dismiss" on the banner: hidden until a newer version than this one comes out.
         * Saved in settings.json (the desktop window starts with empty web storage every launch),
         * sending only this key so unsaved edits in the Settings dialog are not saved with it.
         */
        async dismissUpdate() {
            const version = this.updateInfo?.latest;
            if (!version) return;
            this.config.dismissed_update = version;
            if (this.settingsSnapshot) this.settingsSnapshot.dismissed_update = version;   // Cancel must not bring it back
            try {
                await fetch('/api/config', {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ dismissed_update: version })
                });
            } catch (error) {
                console.error('Failed to save the dismissed version:', error);
            }
        },

        /** The support note in the "Processing Complete" card: after every export until turned off */
        get showSupportAsk() {
            return !!this.successMessage && !this.config.hide_support_ask;
        },

        /**
         * "Don't show this again" on the support note.  Saved in settings.json, not
         * localStorage: the desktop window starts with empty web storage every launch.
         * Sends only this key, so unsaved edits in the Settings dialog are not saved with it.
         */
        async hideSupportAsk() {
            this.config.hide_support_ask = true;
            if (this.settingsSnapshot) this.settingsSnapshot.hide_support_ask = true;   // Cancel must not bring it back
            try {
                await fetch('/api/config', {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ hide_support_ask: true })
                });
            } catch (error) {
                console.error('Failed to save support note choice:', error);
            }
        },

        /**
         * Open desktop folder picker for output directory
         */
        async chooseOutputFolder() {
            try {
                if (!window.pywebview || !window.pywebview.api || !window.pywebview.api.select_output_folder) {
                    this.notify('The folder picker is available in the desktop app only.', { type: 'info' });
                    return;
                }

                const selected = await window.pywebview.api.select_output_folder(this.config.output_dir || '');
                if (selected) {
                    this.config.output_dir = selected;
                }
            } catch (error) {
                console.error('Failed to choose output folder:', error);
                this.notify('Failed to open the folder picker.', { type: 'error' });
            }
        },

        /**
         * Check if a file has a supported extension
         */
        isSupportedFile(filename) {
            const ext = filename.toLowerCase().substring(filename.lastIndexOf('.'));
            return this.supportedExtensions.includes(ext);
        },

        // ---------------------------------------------------------------
        // Import from folder
        // ---------------------------------------------------------------

        /** True when the desktop shell offers a native file dialog */
        detectDesktopPicker() {
            this.desktopPicker = typeof window !== 'undefined'
                && typeof window.pywebview?.api?.choose_import_files === 'function';
            return this.desktopPicker;
        },

        /** The folder tab shows when an import dir is configured or the desktop dialog exists */
        get showFolderTab() {
            return this.importInfo.enabled || this.desktopPicker;
        },

        /** Every stable source can be selected again, even after a previous import or export. */
        get importableFiles() {
            return (this.importInfo.files || []).filter(f => f.stable !== false);
        },

        /** Reload the folder listing; failures leave the previous list in place */
        async loadImportList() {
            this.importLoading = true;
            try {
                const response = await fetch('/api/import');
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const data = await response.json();
                this.importInfo = {
                    enabled: !!data.enabled,
                    dir: data.dir || '',
                    error: data.error || null,
                    files: data.files || []
                };
                // Drop ticks for rows that vanished or became unselectable
                const ok = new Set(this.importableFiles.map(f => f.name));
                this.importSelected = this.importSelected.filter(n => ok.has(n));
            } catch (error) {
                console.error('Failed to list import folder:', error);
            } finally {
                this.importLoading = false;
            }
        },

        /** Open on the folder tab only when it has recordings: an empty one would hide the drop zone */
        chooseDefaultImportTab() {
            this.importTab = this.importInfo.files.length > 0 ? 'folder' : 'upload';
        },

        isImportSelected(name) {
            return this.importSelected.includes(name);
        },

        toggleImportSelected(name) {
            this.importSelected = this.isImportSelected(name)
                ? this.importSelected.filter(n => n !== name)
                : [...this.importSelected, name];
        },

        get allImportSelected() {
            const n = this.importableFiles.length;
            return n > 0 && this.importableFiles.every(f => this.importSelected.includes(f.name));
        },

        toggleImportAll() {
            this.importSelected = this.allImportSelected ? [] : this.importableFiles.map(f => f.name);
        },

        /** A queue entry is not proof of a completed export. */
        importFileLabel(file) {
            if (file.stable === false) return 'Still copying…';
            const entry = this.uploadedFiles.find(item => item.id === file.imported_id);
            const status = entry?.status || file.imported_status;
            if (status === 'processing') return 'Processing…';
            if (status === 'completed') return 'Complete';
            return file.imported_id ? 'In queue' : '';
        },

        /** Row and checkbox use the same selection behavior; existing sessions are reused. */
        onImportRowClick(file) {
            if (file.stable !== false) this.toggleImportSelected(file.name);
        },

        /** Import the ticked folder files */
        async importSelectedFiles() {
            if (!this.importSelected.length) return;
            await this.postImport({ names: [...this.importSelected] });
            this.importSelected = [];
        },

        /** Desktop: native multi-select dialog, then import the chosen paths */
        async chooseImportFiles() {
            if (this.importBusy || !this.detectDesktopPicker()) return;
            let paths;
            try {
                paths = await window.pywebview.api.choose_import_files();
            } catch (error) {
                this.notifyError('Could not open the file dialog', error);
                return;
            }
            if (!paths || !paths.length) return;
            await this.postImport({ paths });
        },

        /** POST /api/import and queue the returned files like an upload */
        async postImport(body) {
            this.importBusy = true;
            try {
                await this.commitAllRemovals();
                const response = await fetch('/api/import', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body)
                });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const data = await response.json();

                const known = new Set(this.uploadedFiles.map(f => f.id));
                const added = [];
                let replacedCurrentBy = null;
                (data.files || []).forEach(file => {
                    // The file changed on disk, so the server started over: the old entry is gone
                    if (file.replaces) {
                        if (file.replaces === this.currentFileId) replacedCurrentBy = file.id;
                        this.uploadedFiles = this.uploadedFiles.filter(entry => entry.id !== file.replaces);
                        this.notify(`"${file.filename}" changed on disk, so it was imported again. Earlier splits for it are gone.`, { type: 'warning' });
                    }
                    if (known.has(file.id)) {
                        const existing = this.uploadedFiles.find(entry => entry.id === file.id);
                        if (file.status) existing.status = file.status;
                        return;
                    }
                    known.add(file.id);
                    const entry = {
                        ...file,
                        status: file.status || 'uploaded'
                    };
                    this.uploadedFiles.push(entry);
                    added.push(entry);
                });
                if (replacedCurrentBy) {
                    this.selectFile(replacedCurrentBy);
                } else if (!this.currentFile && data.files?.length > 0) {
                    this.selectFile((added[0] || data.files[0]).id);
                } else if (data.files?.length === 1 && !added.length && data.files[0].id !== this.currentFileId) {
                    // Not the recording on screen: selectFile would clear its splits and release
                    this.selectFile(data.files[0].id);
                }

                const skipped = data.skipped || [];
                if (skipped.length) {
                    const shown = skipped.slice(0, 3).map(s => `${s.name} — ${s.reason}`);
                    if (skipped.length > 3) shown.push(`and ${skipped.length - 3} more`);
                    this.notify(`${skipped.length} file(s) not imported: ${shown.join('; ')}`, { type: 'warning' });
                }
            } catch (error) {
                this.notifyError('Import failed', error);
            } finally {
                this.importBusy = false;
            }
            await this.loadImportList();
        },

        /**
         * Handle file drop
         */
        async handleDrop(event) {
            this.dragging = false;
            const dropped = Array.from(event.dataTransfer.files);
            const files = dropped.filter(f => this.isSupportedFile(f.name));

            const skipped = dropped.length - files.length;
            if (skipped > 0) {
                this.showUploadNotice(`${skipped} file(s) skipped — only WAV and AIFF are supported`);
            }

            await this.uploadFiles(files);
        },

        /**
         * Show a transient notice under the upload zone (replaces any
         * previous one so an old timer can't clear a newer message early)
         */
        showUploadNotice(message) {
            this.uploadNotice = message;
            if (this._uploadNoticeTimer) clearTimeout(this._uploadNoticeTimer);
            this._uploadNoticeTimer = setTimeout(() => { this.uploadNotice = ''; }, 6000);
        },

        /**
         * Handle file selection from input
         */
        async handleFileSelect(event) {
            const files = Array.from(event.target.files);
            await this.uploadFiles(files);
            event.target.value = '';
        },

        /**
         * Upload files to server with progress tracking
         */
        async uploadFiles(files) {
            if (files.length === 0) return;

            const formData = new FormData();
            files.forEach(file => formData.append('files', file));

            return new Promise((resolve, reject) => {
                const xhr = new XMLHttpRequest();

                // Track upload progress. When the last byte is sent the
                // server still has to write the file and probe its duration,
                // so switch to a "finalizing" state instead of hiding the bar.
                xhr.upload.addEventListener('progress', (e) => {
                    if (e.lengthComputable) {
                        this.uploadProgress = (e.loaded / e.total) * 100;
                        if (e.loaded >= e.total) {
                            this.uploadFinalizing = true;
                        }
                    }
                });

                // Handle completion
                xhr.addEventListener('load', () => {
                    this.uploadProgress = 100;
                    this.uploadFinalizing = false;

                    if (xhr.status >= 200 && xhr.status < 300) {
                        try {
                            const data = JSON.parse(xhr.responseText);

                            data.files.forEach(file => {
                                this.uploadedFiles.push({
                                    ...file,
                                    status: 'uploaded',
                                    musicDuration: null   // Filled by the background scan (scan_complete / /api/scan)
                                });
                            });

                            if (data.files.length === 0) {
                                this.showUploadNotice('No files were uploaded — only WAV and AIFF are supported');
                            }

                            if (!this.currentFile && data.files.length > 0) {
                                this.selectFile(data.files[0].id);
                            }

                            // Reset progress after a short delay — the queue
                            // panel is the success feedback, no alert needed.
                            setTimeout(() => {
                                this.uploadProgress = 0;
                            }, 1000);

                            resolve(data);
                        } catch (error) {
                            console.error('Upload failed:', error);
                            this.notify('Upload failed: invalid response from the server.', { type: 'error' });
                            this.uploadProgress = 0;
                            reject(error);
                        }
                    } else {
                        console.error('Upload failed:', xhr.statusText);
                        this.notify('Upload failed' + (xhr.statusText ? ': ' + xhr.statusText : '.'), { type: 'error' });
                        this.uploadProgress = 0;
                        reject(new Error(xhr.statusText));
                    }
                });

                // Handle errors
                xhr.addEventListener('error', () => {
                    console.error('Upload failed');
                    this.notify('Upload failed: could not reach the server.', { type: 'error' });
                    this.uploadProgress = 0;
                    this.uploadFinalizing = false;
                    reject(new Error('Upload failed'));
                });

                // Send the request
                xhr.open('POST', '/api/upload');
                xhr.send(formData);
            });
        },

        // ---------------------------------------------------------------
        // Toasts (replace alert()/confirm(); destructive actions use Undo)
        // ---------------------------------------------------------------

        /**
         * Show a toast.  notify(message, { type, action: {label, fn}, timeout, onClose })
         *  - type: 'info' | 'success' (auto-dismiss after 5 s) | 'warning' | 'error' (sticky)
         *  - timeout: ms override (0 = sticky)
         *  - action: button on the toast; clicking runs fn and closes the toast
         *  - onClose(reason): reason is 'timeout' | 'dismiss' | 'action' | 'commit' | 'evict'
         *    (used by undo flows; 'commit' = a pending removal was committed early,
         *    'evict' = pushed out by the stack cap, which never happens to a toast with an action)
         * Hovering or focusing a toast pauses its timer.  Returns the toast id.
         */
        notify(message, opts = {}) {
            const type = ['info', 'success', 'warning', 'error'].includes(opts.type) ? opts.type : 'info';
            const sticky = type === 'warning' || type === 'error';
            const timeout = opts.timeout !== undefined ? opts.timeout : (sticky ? 0 : 5000);
            message = String(message);

            // An identical toast already on screen is refreshed, not stacked
            const duplicate = this.toasts.find(t => t.message === message && t.type === type && !t.action && !opts.action);
            if (duplicate) {
                this._armToast(duplicate.id, timeout);
                return duplicate.id;
            }

            const id = ++this._toastSeq;
            this.toasts.push({
                id, message, type,
                action: opts.action || null,
                onClose: opts.onClose || null
            });
            // Keep the stack short: the oldest other toast without an action makes room.  Toasts
            // with an action (Undo) are never evicted, so the stack may grow past the cap.
            while (this.toasts.length > MAX_TOASTS) {
                const oldest = this.toasts.find(t => !t.action && t.id !== id);
                if (!oldest) break;
                this.dismissToast(oldest.id, 'evict');
            }
            this._armToast(id, timeout);
            return id;
        },

        /** Icon shown beside a toast so its type is not conveyed by colour alone */
        toastIcon(type) {
            return { success: '✓', warning: '⚠', error: '✕' }[type] || 'ℹ';
        },

        _armToast(id, ms) {
            this._clearToastTimer(id);
            if (!(ms > 0)) return;
            const handle = setTimeout(() => this.dismissToast(id, 'timeout'), ms);
            if (handle && handle.unref) handle.unref();   // Node (frontend tests) only
            this._toastTimers[id] = { handle, remaining: ms, startedAt: Date.now() };
        },

        _clearToastTimer(id) {
            const timer = this._toastTimers[id];
            if (timer) clearTimeout(timer.handle);
            delete this._toastTimers[id];
        },

        /** Hover/focus: stop the countdown, remembering how much was left */
        pauseToast(id) {
            const timer = this._toastTimers[id];
            if (!timer || timer.paused) return;
            clearTimeout(timer.handle);
            timer.remaining = Math.max(timer.remaining - (Date.now() - timer.startedAt), 500);
            timer.paused = true;
        },

        /** Mouse leave / focus out: continue with the remaining time */
        resumeToast(id) {
            const timer = this._toastTimers[id];
            if (!timer || !timer.paused) return;
            this._armToast(id, timer.remaining);
        },

        /** Close a toast; reason is passed to its onClose callback */
        dismissToast(id, reason = 'dismiss') {
            const index = this.toasts.findIndex(t => t.id === id);
            if (index === -1) return;
            const [toast] = this.toasts.splice(index, 1);
            this._clearToastTimer(id);
            if (toast.onClose) {
                try { toast.onClose(reason); } catch (e) { console.error('Toast onClose failed:', e); }
            }
        },

        /** Run a toast's action button */
        runToastAction(id) {
            const toast = this.toasts.find(t => t.id === id);
            if (!toast || !toast.action) return;
            const actionFn = toast.action.fn;
            this.dismissToast(id, 'action');
            if (actionFn) actionFn();
        },

        /** Convenience for error toasts from catch blocks */
        /** A response's `detail` as text: FastAPI sends a list of {loc, msg} objects for a request it rejects (422). */
        detailText(detail) {
            if (Array.isArray(detail)) {
                return detail.map(item => {
                    if (!item || typeof item !== 'object') return String(item);
                    const field = Array.isArray(item.loc) ? item.loc.filter(part => part !== 'body').join(' > ') : '';
                    return field ? `${field}: ${item.msg}` : String(item.msg ?? '');
                }).filter(Boolean).join('; ');
            }
            return typeof detail === 'string' ? detail : '';
        },

        notifyError(prefix, error) {
            const detail = error && error.message ? error.message : String(error || '');
            return this.notify(detail ? `${prefix}: ${detail}` : prefix, { type: 'error' });
        },

        /** Why an edit Undo for `fileId` can't run now, or '' when it can. */
        undoBlockedReason(fileId) {
            if (this.currentFileId !== fileId) return 'Switch back to that file to undo.';
            if (this.analyzing) return 'Wait for track detection to finish, then undo.';
            if (this.isProcessing) return "Can't undo while an export is running.";
            return '';
        },

        /**
         * Undo toast.  Its button first checks undoBlockedReason(fileId); a refusal is a
         * warning toast and leaves the state alone.  guard: false skips that check (file
         * removal must stay undoable while another file is open).
         */
        notifyUndo(message, undo, { fileId = null, guard = true, type = 'info', timeout = UNDO_TOAST_MS, onClose } = {}) {
            return this.notify(message, {
                type, timeout, onClose,
                action: {
                    label: 'Undo',
                    fn: () => {
                        const blocked = guard ? this.undoBlockedReason(fileId) : '';
                        if (blocked) {
                            this.notify(blocked, { type: 'warning', timeout: 6000 });
                            return;
                        }
                        undo();
                    }
                }
            });
        },

        /**
         * Copy of the track-editing state that Undo flows restore: tracks,
         * release and mapping.  Tracks are cloned (they are edited in place);
         * the release is replaced, never mutated, so a reference is enough.
         * Search results are not part of it (see snapshotSearch): a search made
         * after an edit must survive that edit's Undo.  snapshotEdits,
         * restoreEdits and clearEditState cover the same fields.
         */
        snapshotEdits() {
            return {
                detectedTracks: this.detectedTracks.map(track => ({ ...track })),
                selectedRelease: this.selectedRelease,
                prefixPartTitles: this.prefixPartTitles,
                trackCountMismatch: this.trackCountMismatch,
                trackMappingReversed: this.trackMappingReversed,
                customMapping: [...this.customMapping],
                selectedSides: [...this.selectedSides],
                suggestedSides: [...this.suggestedSides],
                sidesSuggestionReason: this.sidesSuggestionReason,
                sidesTouched: this.sidesTouched,
                expectedBoundaries: [...this.expectedBoundaries],
                boundariesEdited: this.boundariesEdited
            };
        },

        /** Put a snapshotEdits() copy back and redraw the waveform regions */
        restoreEdits(snapshot) {
            this.detectedTracks = snapshot.detectedTracks.map(track => ({ ...track }));
            // The prefix choice belongs to a release: a later choice on the same one is not undone
            if (snapshot.selectedRelease?.id !== this.selectedRelease?.id) this.prefixPartTitles = snapshot.prefixPartTitles !== false;
            this.selectedRelease = snapshot.selectedRelease;
            if (snapshot.selectedRelease) this.rememberSplits();   // the restored release's split state is the current one
            this.trackForm = null;
            this.resetDonors();   // the list was fetched for another release (or another copy of it)
            if (snapshot.selectedRelease) this._pendingPickId = null;   // a card still loading must not replace it
            // The preview is keyed by release id: load it for a different release the Undo put back
            if (snapshot.selectedRelease && snapshot.selectedRelease.id !== this.albumDescription.releaseId) {
                this.loadAlbumDescription();
            }
            this.trackCountMismatch = snapshot.trackCountMismatch;
            this.trackMappingReversed = snapshot.trackMappingReversed;
            this.customMapping = [...snapshot.customMapping];
            this.selectedSides = [...snapshot.selectedSides];
            this.suggestedSides = [...snapshot.suggestedSides];
            this.sidesSuggestionReason = snapshot.sidesSuggestionReason;
            this.sidesTouched = !!snapshot.sidesTouched;
            this.expectedBoundaries = [...snapshot.expectedBoundaries];
            this.boundariesEdited = snapshot.boundariesEdited;
            this.boundaryEditCount++;   // an Undo replaces the boundaries outside detection
            this.editBanner = false;
            this.addTrackRegions();   // draws the ghost markers too
        },

        /** Reset the fields snapshotEdits() covers (no tracks, no release, no mapping, no sides) */
        clearEditState() {
            this.detectedTracks = [];
            this.selectedRelease = null;
            this.trackForm = null;
            this.prefixPartTitles = true;
            this.resetDonors();
            this.trackCountMismatch = false;
            this.trackMappingReversed = false;
            this.customMapping = [];
            this.selectedSides = [];
            this.suggestedSides = [];
            this.sidesSuggestionReason = '';
            this.sidesTouched = false;
            this.resetEditState();
        },

        /** Search results and query, for the flows that clear them (re-analyze, removing the open file) */
        snapshotSearch() {
            return {
                results: this.searchResults, query: this.searchQuery,
                searchedQuery: this.searchedQuery, page: this.searchPage, hasMore: this.searchHasMore
            };
        },

        restoreSearch(saved) {
            this.searchResults = saved.results;
            this.searchQuery = saved.query;
            this.searchedQuery = saved.searchedQuery;
            this.searchPage = saved.page;
            this.searchHasMore = saved.hasMore;
            // The loaders of the restored cards stopped when their search was superseded
            // (removing the file bumped searchSeq): fill in the tracklists still missing.
            const seq = ++this.searchSeq;
            const missing = this.searchResults.filter(r => !r.tracks).map(r => r.id);
            if (missing.length) {
                this.detailsSettled = false;
                this.searchResults.forEach(r => { if (!r.tracks) r.detailStatus = 'pending'; });
                this.loadAllReleaseDetails(seq, missing);
            } else {
                this.detailsSettled = true;
            }
        },

        /**
         * Select a file from the queue
         */
        selectFile(fileId) {
            // Already open: everything below would throw away its splits and release, then search again.
            if (fileId === this.currentFileId) return;
            // Detection writes into the open recording: switching mid-way would hand it
            // the new file's tracks (a release pick starts detection by itself).
            if (this.analyzing) {
                this.notify('Wait for track detection to finish before switching recordings.', { type: 'warning', timeout: 5000 });
                return;
            }
            this.releaseIdLoading = false;   // a lookup for the previous recording is dropped on arrival
            this.currentFileId = fileId;
            this.currentFile = this.uploadedFiles.find(f => f.id === fileId);
            if (this.currentFile && !(this.currentFile.musicDuration > 0)) {
                this.fetchScan(fileId);
            } else if (this.currentFile) {
                this.fetchHum(fileId);   // scan already done: no scan_complete will announce it
            }
            this.loadCachedClicks(fileId);
            this.clearEditState();
            this.resetSearchResults();
            this._pendingPickId = null;
            this.releaseIdNotice = '';
            this.releaseIdInput = '';
            this.searchNotice = '';
            // A search of the previous file is superseded: its reply (and its tracklist
            // loads) are dropped by the sequence check, and its loading flag must not
            // block this file's search.
            this.searchLoading = false;
            this.searchSeq++;
            this.successMessage = '';
            this.processingProgress = 0;
            this.processingMessage = '';

            this.destroyWaveform();

            if (this.currentFile) {
                this.searchQuery = this.cleanFilename(this.currentFile.filename);
                // Discogs first: start looking right away (not awaited, the UI stays usable).
                // Without a token there is nothing to search; "Skip Discogs" still works.
                if (this.discogsConfigured && this.searchQuery.trim()) this.searchDiscogs();
            }
        },

        /**
         * Remove a file from the queue.  The entry disappears at once and an
         * Undo toast is shown; the server-side DELETE only happens once the
         * undo window has passed (or the toast is closed / the page unloads).
         */
        removeFile(fileId, undoMs = 8000) {
            const index = this.uploadedFiles.findIndex(f => f.id === fileId);
            if (index === -1 || this.pendingRemovals[fileId]) return;

            const file = this.uploadedFiles[index];
            const isCurrent = this.currentFileId === fileId;
            // The file's own status covers an export left running while another file is open;
            // the open file is also refused while its export request is still being sent.
            if (file.status === 'processing' || (isCurrent && (this.analyzing || this.isProcessing))) {
                this.notify('Wait for the current analysis or export to finish before removing this file.', { type: 'warning', timeout: 5000 });
                return;
            }

            const entry = {
                file,
                order: this.uploadedFiles.map(f => f.id),   // queue order before this removal, for Undo
                wasCurrent: isCurrent,
                snapshot: isCurrent ? this.snapshotEdits() : null,
                search: isCurrent ? this.snapshotSearch() : null,
                committed: false,
                toastId: null
            };
            this.pendingRemovals = { ...this.pendingRemovals, [fileId]: entry };

            this.uploadedFiles = this.uploadedFiles.filter(f => f.id !== fileId);
            if (isCurrent) {
                this.destroyWaveform();
                this.currentFileId = null;
                this.currentFile = null;
                this.clearEditState();
                this.resetSearchResults();
                this.searchLoading = false;
                this.searchSeq++;   // drop the replies of a search still running for this file
                this._pendingPickId = null;   // ... and of a release pick (card or pasted link) still loading
                this.releaseIdLoading = false;
            }

            const removedMessage = file.in_place
                ? `Removed "${file.filename}" from the queue. The original file stays in the import folder.`
                : `Removed "${file.filename}" from the queue.`;
            entry.toastId = this.notifyUndo(removedMessage, () => this.undoRemoveFile(fileId), {
                guard: false,
                timeout: undoMs,
                // Any close other than Undo (timeout, X button, page unload) makes it final
                onClose: (reason) => { if (reason !== 'action') this.commitRemoval(fileId); }
            });
        },

        /** Put a soft-removed file back in its old queue position */
        async undoRemoveFile(fileId) {
            const entry = this.pendingRemovals[fileId];
            if (!entry || entry.committed) return;
            const remaining = { ...this.pendingRemovals };
            delete remaining[fileId];
            this.pendingRemovals = remaining;

            this.reinsertFile(entry.file, entry.order);

            // Re-select it only if nothing else was opened in the meantime
            if (entry.wasCurrent && !this.currentFileId) {
                // Nothing analyzed yet: select it like a fresh click (search query from the filename)
                if (entry.snapshot.detectedTracks.length === 0) {
                    this.selectFile(fileId);
                    return;
                }
                this.currentFileId = fileId;
                this.currentFile = entry.file;
                this.restoreEdits(entry.snapshot);
                this.restoreSearch(entry.search);
                await this.initWaveform();
            }
        },

        /**
         * Put a removed file back where it was in `order` (the queue's ids before its
         * removal): before the first later file still queued, else after the nearest
         * earlier one, else at the end.  Removals and Undos may interleave in any order.
         */
        reinsertFile(file, order) {
            const files = this.uploadedFiles.filter(f => f.id !== file.id);
            const at = order.indexOf(file.id);
            const position = id => files.findIndex(f => f.id === id);
            let index = -1;
            if (at !== -1) {
                for (const id of order.slice(at + 1)) {
                    index = position(id);
                    if (index !== -1) break;
                }
                for (const id of index === -1 ? order.slice(0, at).reverse() : []) {
                    const before = position(id);
                    if (before !== -1) { index = before + 1; break; }
                }
            }
            files.splice(index === -1 ? files.length : index, 0, file);
            this.uploadedFiles = files;
        },

        /** Really delete a soft-removed file on the server */
        async commitRemoval(fileId, { keepalive = false } = {}) {
            const entry = this.pendingRemovals[fileId];
            if (!entry || entry.committed) return;
            entry.committed = true;
            if (entry.toastId) this.dismissToast(entry.toastId, 'commit');
            try {
                const response = await fetch(`/api/queue/${fileId}`, { method: 'DELETE', keepalive });
                if (!response.ok && response.status !== 404) {
                    throw new Error(`HTTP ${response.status}`);
                }
                // The "In queue" marker in the folder list clears now
                if (entry.file.in_place) this.loadImportList();
            } catch (error) {
                // The server still has it: bring the file back so the queue
                // reflects reality, and say so.
                console.error('Failed to remove file:', error);
                if (!this.uploadedFiles.some(f => f.id === fileId)) {
                    this.reinsertFile(entry.file, entry.order);
                }
                this.notifyError(`Could not remove "${entry.file.filename}"`, error);
            } finally {
                const remaining = { ...this.pendingRemovals };
                delete remaining[fileId];
                this.pendingRemovals = remaining;
            }
        },

        /** Commit every pending removal now (page unload) */
        commitAllRemovals(opts = {}) {
            return Promise.all(Object.keys(this.pendingRemovals).map(id => this.commitRemoval(id, opts)));
        },

        /**
         * Analyze file for silence detection
         */
        async analyzeFile() {
            if (!this.currentFileId || this.analyzing || this.currentFileExporting) return;

            this.analyzing = true;
            this.rescanNotice = '';
            this.processingMessage = 'Analyzing...';

            try {
                const response = await fetch('/api/analyze', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ file_id: this.currentFileId })
                });
                const data = await response.json();

                if (!response.ok || !data.tracks) {
                    throw new Error(data.detail || 'Analysis failed');
                }

                this.setDetectedTracks(data.tracks);
                this.processingMessage = '';

                const file = this.uploadedFiles.find(f => f.id === this.currentFileId);
                if (file) {
                    file.status = 'analyzed';
                }

                // A release may be picked already (Discogs first): its mapping and track-count
                // check need the tracks that just arrived. The release, its sides and the
                // search results are left alone.
                if (this.selectedRelease) {
                    this.resetMappingToTargets();
                }

                if (this.detectedTracks.length === 0) {
                    // No waveform either: initWaveform keeps an existing one, so the retry's
                    // tracks would get no regions.
                    this.notify('No tracks were found in this recording. Try another release or adjust the silence settings.', { type: 'warning' });
                } else {
                    await this.initWaveform();
                }
            } catch (error) {
                console.error('Analysis failed:', error);
                this.notifyError('Analysis failed', error);
                this.processingMessage = '';
                // With a release picked, show the count mismatch (and its Smart Rescan /
                // Snap to Discogs options) instead of an empty mapping.
                if (this.selectedRelease) {
                    this.resetMappingToTargets();
                }
            } finally {
                this.analyzing = false;
            }
        },

        /**
         * Re-analyze file with current settings.  Runs immediately; an Undo
         * toast restores the previous boundaries and release.
         */
        async reanalyzeFile() {
            if (!this.currentFileId || this.analyzing || this.currentFileExporting) return;

            const fileId = this.currentFileId;
            const snapshot = this.snapshotEdits();

            // The Discogs search is independent of detection: its results stay.
            this.clearEditState();
            this.destroyWaveform();
            await this.analyzeFile();

            if (this.currentFileId !== fileId) return;
            if (this.detectedTracks.length === 0 && snapshot.detectedTracks.length > 0) {
                // Analysis failed (analyzeFile already showed the error). Nobody
                // confirmed the reset, so put the previous boundaries back.
                await this.restoreSnapshotWithWaveform(snapshot);
                return;
            }
            if (this.detectedTracks.length > 0) {
                this.notifyUndo('Re-analyzed. Boundaries and release were reset.',
                    () => this.restoreSnapshotWithWaveform(snapshot), { fileId });
            }
        },

        /**
         * Undo of a flow that replaced the whole analysis (re-analyze); its Undo toast
         * checks undoBlockedReason first.
         */
        async restoreSnapshotWithWaveform(snapshot) {
            this.destroyWaveform();
            this.restoreEdits(snapshot);   // regions are redrawn by initWaveform below
            await this.$nextTick();
            await this.initWaveform();
        },

        /**
         * Smart Rescan: ask the backend to sweep detection settings until it
         * finds the expected number of tracks.  Unlike reanalyzeFile(), this
         * keeps the Discogs search/selection intact so it works as a quick
         * retry from the track-count-mismatch warning too.
         */
        async smartRescan(target) {
            target = parseInt(target, 10);
            if (!this.currentFileId || this.analyzing || this.currentFileExporting) return;
            if (!target || target < 1 || target > MAX_GUIDED_TRACKS) {
                this.rescanNotice = `Enter how many songs the recording contains (1–${MAX_GUIDED_TRACKS}) first.`;
                return;
            }

            this.analyzing = true;
            this.rescanNotice = '';
            this.processingMessage = `Rescanning for ${target} tracks...`;
            this.pauseWaveform();

            try {
                const response = await fetch('/api/rescan', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        file_id: this.currentFileId,
                        expected_tracks: target
                    })
                });
                const data = await response.json();

                if (!response.ok || !data.tracks) {
                    throw new Error(data.detail || 'Smart rescan failed');
                }

                // A new detection: hand edits and ghost markers of the old one no longer apply.
                this.setDetectedTracks(data.tracks);
                this.processingMessage = '';

                const file = this.uploadedFiles.find(f => f.id === this.currentFileId);
                if (file) {
                    file.status = 'analyzed';
                }

                if (this.selectedRelease) {
                    this.resetMappingToTargets();
                }

                this.destroyWaveform();
                await this.initWaveform();

                this.rescanNotice = data.matched
                    ? `✅ Found exactly ${data.tracks.length} tracks.`
                    : `⚠️ Couldn't find exactly ${target} tracks — closest result is ${data.tracks.length}. Right-click the waveform to add or remove splits manually.`;
            } catch (error) {
                console.error('Smart rescan failed:', error);
                this.rescanNotice = '❌ Smart rescan failed: ' + error.message;
                this.processingMessage = '';
            } finally {
                this.analyzing = false;
            }
        },

        /**
         * Search Discogs for releases from the query box.  Safe to call twice: while a
         * search is running the second call is ignored.  Every search takes a new
         * sequence number, so replies (and tracklist loads) of a superseded search --
         * another file was selected meanwhile -- are dropped instead of shown.
         */
        async searchDiscogs() {
            if (this.searchLoading) return;
            if (!this.searchQuery.trim()) {
                this.searchNotice = 'Please enter a search query';
                return;
            }

            this.searchLoading = true;
            this.resetSearchResults();
            this.searchNotice = '';
            const seq = ++this.searchSeq;
            const query = this.searchQuery;

            try {
                const response = await fetch('/api/search', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ query, max_results: SEARCH_PAGE_SIZE, page: 1 })
                });
                const data = await response.json();
                if (seq !== this.searchSeq) return;   // a file switch superseded this search

                // Surface the server's error (missing token, network down)
                // instead of corrupting searchResults with undefined.
                if (!response.ok || !Array.isArray(data.results)) {
                    throw new Error(data.detail || 'Search failed');
                }

                this.searchResults = data.results.map(newSearchCard);
                this.searchedQuery = query;
                this.searchPage = 1;
                this.searchHasMore = !!data.has_more;

                if (this.searchResults.length === 0) {
                    this.searchNotice = 'No results found. Try a different search query.';
                } else {
                    // Not awaited: the cards are already visible.
                    this.loadAllReleaseDetails(seq);
                }
            } catch (error) {
                if (seq !== this.searchSeq) return;
                console.error('Search failed:', error);
                this.resetSearchResults();
                this.searchNotice = 'Search failed: ' + error.message;
            } finally {
                if (seq === this.searchSeq) {
                    this.searchLoading = false;
                }
            }
        },

        /** Forget the shown results and their "Load more" state (not the query box) */
        resetSearchResults() {
            this.searchResults = [];
            this.detailsSettled = false;
            this.searchedQuery = '';
            this.searchPage = 0;
            this.searchHasMore = false;
            this.searchMoreLoading = false;
            this.searchMoreError = '';
            this.searchMoreNotice = '';
        },

        /**
         * "Load more": fetch the next page of the same query and append it, with its
         * tracklists loading like the first page's. At most SEARCH_MAX_PAGES fetches.
         */
        async loadMoreResults() {
            if (!this.searchHasMore || this.searchLoading || this.searchMoreLoading || this.searchPage >= SEARCH_MAX_PAGES) return;
            const seq = this.searchSeq;
            const page = this.searchPage + 1;
            this.searchMoreLoading = true;
            this.searchMoreError = '';
            this.searchMoreNotice = '';
            try {
                const response = await fetch('/api/search', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ query: this.searchedQuery, max_results: SEARCH_PAGE_SIZE, page })
                });
                const data = await response.json();
                if (seq !== this.searchSeq) return;   // a new search/file replaced these results
                if (!response.ok || !Array.isArray(data.results)) {
                    throw new Error(data.detail || 'Search failed');
                }
                // Discogs' order can shift between requests: never show a release twice
                // (cards are keyed by id, and a duplicate key breaks the grid).
                const shown = new Set(this.searchResults.map(r => r.id));
                const added = data.results.filter(r => !shown.has(r.id)).map(newSearchCard);
                this.searchPage = page;
                this.searchHasMore = !!data.has_more && page < SEARCH_MAX_PAGES;
                if (added.length) {
                    this.detailsSettled = false;
                    this.searchResults = [...this.searchResults, ...added];
                    this.loadAllReleaseDetails(seq, added.map(r => r.id));
                } else {
                    // A full page of already shown ids leaves has_more true: Load more stays, so don't say "no more"
                    this.searchMoreNotice = this.searchHasMore ? 'No new results on this page.' : 'No more results.';
                }
            } catch (error) {
                if (seq !== this.searchSeq) return;
                console.error('Load more failed:', error);
                this.searchMoreError = "Couldn't load more results: " + error.message;
            } finally {
                if (seq === this.searchSeq) this.searchMoreLoading = false;
            }
        },

        /**
         * Fetch full tracklists for the given results (default: all shown) in display
         * order, RELEASE_DETAIL_CONCURRENCY at a time.  Stops as soon as searchSeq moves
         * on (new search or file switch).  Settled only when no result is still pending:
         * "Load more" can run beside the first page's loader.
         */
        async loadAllReleaseDetails(seq, ids = this.searchResults.map(r => r.id)) {
            let next = 0;
            const worker = async () => {
                while (seq === this.searchSeq && next < ids.length) {
                    await this.loadReleaseDetails(ids[next++], seq);
                }
            };
            await Promise.all(Array.from({ length: Math.min(RELEASE_DETAIL_CONCURRENCY, ids.length) }, worker));
            if (seq === this.searchSeq && !this.searchResults.some(r => r.detailStatus === 'pending')) {
                this.detailsSettled = true;
            }
        },

        /**
         * Fetch one release's full details and merge them into its result card.
         * Shares an in-flight request (card click vs. background loader) of the same
         * search; resolves true when the tracklist is loaded.
         */
        loadReleaseDetails(id, seq = this.searchSeq) {
            const existing = this.searchResults.find(r => r.id === id);
            if (existing && existing.tracks) return Promise.resolve(true);
            // Keyed by search too: a load left over from the previous file's search must
            // not be handed to this one (its reply is dropped, the card would stay pending).
            const key = `${seq}:${id}`;
            if (this._detailInflight[key]) return this._detailInflight[key];

            const promise = (async () => {
                try {
                    const response = await fetch(`/api/release/${id}`);
                    const data = await response.json();
                    if (!response.ok || !Array.isArray(data.tracks)) {
                        throw new Error(data.detail || 'Release fetch failed');
                    }
                    if (seq !== this.searchSeq) return false;
                    const result = this.searchResults.find(r => r.id === id);
                    if (!result) return false;
                    Object.assign(result, { ...data, cover_url: data.cover_url || result.cover_url, detailStatus: 'loaded' });
                    return true;
                } catch (error) {
                    if (seq === this.searchSeq) {
                        const result = this.searchResults.find(r => r.id === id);
                        if (result) result.detailStatus = 'error';
                    }
                    console.error('Release details failed:', error);
                    return false;
                } finally {
                    delete this._detailInflight[key];
                }
            })();
            this._detailInflight[key] = promise;
            return promise;
        },

        /**
         * Card click: make sure the tracklist is loaded, then select.  A card whose
         * load failed is retried by the click; the release is only ever selected
         * with its tracks.  The latest click wins: a later pick, Change release or a
         * file switch while this card loads clears _pendingPickId, and its reply then
         * only fills the card.
         */
        async chooseResult(result) {
            if (result.opening) return;
            if (result.tracks) {
                this.selectRelease(result);
                return;
            }
            const seq = this.searchSeq;
            this._pendingPickId = result.id;
            result.opening = true;
            try {
                const ok = await this.loadReleaseDetails(result.id, seq);
                if (ok && seq === this.searchSeq && this._pendingPickId === result.id) {
                    const fresh = this.searchResults.find(r => r.id === result.id);
                    if (fresh) this.selectRelease(fresh);
                }
            } finally {
                if (this._pendingPickId === result.id) this._pendingPickId = null;
                result.opening = false;
            }
        },

        /**
         * Select a release from search results.  Only a release whose tracklist has
         * loaded can be selected (everything downstream reads release.tracks).
         * Picks the side(s) the recording most likely covers, then places exactly that
         * many tracks with guided detection (or asks first when boundaries were edited
         * by hand, see afterTargetsChanged).
         */
        selectRelease(release) {
            if (!Array.isArray(release?.tracks)) return;
            this._pendingPickId = null;   // this pick replaces any card still loading, even when refused below
            if (this.currentFileExporting) {
                this.notify('This recording is exporting. Pick a release when the export has finished.', { type: 'warning', timeout: 5000 });
                return;
            }
            if (this.analyzing) {
                this.notify('Wait for track detection to finish before picking a release.', { type: 'warning', timeout: 5000 });
                return;
            }
            const fromOtherRecording = this._splitMemory[release.id]?.fileId !== this.currentFileId;
            const resplit = this.withRememberedSplits(release);
            this.selectedRelease = resplit;
            const installed = this.selectedRelease;   // as read back (Alpine's proxy), for the Undo's identity check
            // A per-release choice: the one remembered with the split, else the prefix on
            this.prefixPartTitles = resplit !== release ? this._splitMemory[release.id].prefix !== false : true;
            this.resetDonors();
            this.loadAlbumDescription();
            this.applySideSuggestion(installed);   // from the split tracks: the sides' lengths are the parts'

            this.resetMappingToTargets();
            this.afterTargetsChanged();
            if (resplit !== release) this.announceRememberedSplits(installed, fromOtherRecording);
        },

        /**
         * Say that the pick came up split like before, with an Undo that keeps every auto-split work
         * whole: one edit and one re-detection, not one per work (the first re-detection would mark
         * the recording as analyzing and refuse the rest).
         */
        announceRememberedSplits(installed, fromOtherRecording) {
            const titles = this.indexTracks.filter(entry => entry.unfolded).map(entry => entry.title);
            const fileId = this.currentFileId;
            const origin = fromOtherRecording ? 'as on your other recording' : 'as before';
            this.notifyUndo(`Split ${titles.join(', ')} into parts, ${origin}.`, () => {
                if (this.currentFileId !== fileId || this.selectedRelease !== installed) {
                    this.notify('The release has changed since; this Undo no longer applies.', { type: 'warning', timeout: 6000 });
                    return;
                }
                if (this.analyzing || this.currentFileExporting) return;
                this.mergeAllIndexTracks();
            }, { fileId, type: 'info' });
        },

        /** Keep every split work of the selected release as one track, in a single copy-on-write edit. */
        mergeAllIndexTracks() {
            const release = this.selectedRelease;
            const entries = this.indexTracks.filter(entry => entry.unfolded);
            if (!release || !entries.length) return;
            const allSides = this.selectedSides.length === this.sideChips.length;
            const edited = { ...release, tracks: JSON.parse(JSON.stringify(release.tracks)) };
            // Last work first, so the earlier entries' indexes stay valid. Exactly each work's own
            // tracks are removed (as in setIndexUnfolded), never a custom track that sits among them.
            for (const entry of entries.slice().reverse()) {
                const umbrella = JSON.parse(JSON.stringify(entry.umbrella));
                edited.tracks = edited.tracks.filter(track => !this.isPartOf(track, entry.umbrella));
                edited.tracks.splice(entry.index, 0, umbrella);
            }
            this.selectedRelease = edited;
            this.rememberSplits();
            this.afterIndexChange(release.id, allSides);
        },

        /** Pick the sides this recording most likely holds (by its length) for `release` and select them */
        applySideSuggestion(release) {
            const suggestion = this.suggestSides(
                release,
                this.currentFile?.musicDuration || this.currentFile?.duration
            );
            this.selectedSides = suggestion.sides;
            this.suggestedSides = suggestion.sides;
            this.sidesSuggestionReason = suggestion.reason;
            this.sidesTouched = false;
        },

        /**
         * True while the open recording itself is being exported.  Not `isProcessing` alone: that
         * flag is global, and another recording may be opened and detected during an export.
         * Re-detecting the exporting recording would make the server reject the request with a
         * WebSocket `error` for that file, which the export handler shows as a failed export.
         */
        get currentFileExporting() {
            return this.isProcessing
                && this.uploadedFiles.find(f => f.id === this.currentFileId)?.status === 'processing';
        },

        /**
         * Release sides as chips (with counts/lengths) for the selected release
         */
        get sideChips() {
            return this.releaseSides(this.selectedRelease);
        },

        /**
         * Scope presets for the selected release: "Full album" plus one per
         * disc (sides pair up in order: A/B = disc 1, C/D = disc 2 ...).
         * Disc presets only exist when the release has more than 2 sides.
         */
        get sidePresets() {
            return this.presetsFor(this.sideChips);
        },

        /** Does the current selection exactly equal this side set? */
        sidesEqualSelection(sides) {
            return sides.length === this.selectedSides.length &&
                sides.every(key => this.selectedSides.includes(key));
        },

        /** Is this exact side set what the auto-suggestion picked by length? */
        isMatchedScope(sides) {
            return this.sidesSuggestionReason === 'length' &&
                sides.length === this.suggestedSides.length &&
                sides.every(key => this.suggestedSides.includes(key));
        },

        /** Muted note shown when the scope was defaulted rather than matched by length */
        get defaultScopeNote() {
            if (this.sidesSuggestionReason !== 'default' || this.sideChips.length <= 1) return '';
            if (!this.sidesEqualSelection(this.suggestedSides)) return '';
            return 'Defaulted to the full album. Pick a disc or side if this recording holds less.';
        },

        /** Apply a scope preset and re-run detection */
        applyPreset(sides) {
            // An export keeps the session busy: the backend would reject it and report the export as failed
            if (this.analyzing || this.currentFileExporting) return;
            this.selectedSides = this.sideChips.map(g => g.side).filter(key => sides.includes(key));
            this.sidesTouched = true;   // even a pick equal to the default is the user's own choice
            this.resetMappingToTargets();
            this.afterTargetsChanged();
        },

        /**
         * Toggle a side chip (multi-select, at least one side stays selected)
         * and re-run detection for the new track count.
         */
        toggleSide(side) {
            if (this.analyzing || this.currentFileExporting) return;

            const isSelected = this.selectedSides.includes(side);
            if (isSelected && this.selectedSides.length === 1) return;

            const wanted = isSelected
                ? this.selectedSides.filter(key => key !== side)
                : [...this.selectedSides, side];
            // Keep release order regardless of click order
            this.selectedSides = this.sideChips.map(g => g.side).filter(key => wanted.includes(key));
            this.sidesTouched = true;

            this.resetMappingToTargets();
            this.afterTargetsChanged();
        },

        /**
         * Release tracks on the selected sides, in release order, each carrying its
         * releaseIdx into selectedRelease.tracks.
         */
        get targetTracks() {
            if (!this.selectedRelease) return [];
            return this.releaseSides(this.selectedRelease)
                .filter(g => this.selectedSides.includes(g.side))
                .flatMap(g => g.tracks)
                .sort((a, b) => a.releaseIdx - b.releaseIdx);
        },

        /**
         * Point customMapping at targetTracks (detected track i -> i-th target; clamped to
         * the last target when there are more detected tracks than targets), un-reverse,
         * and recompute the track-count warning.  customMapping holds indices into
         * selectedRelease.tracks, so a side that is a subset maps correctly.  Run whenever
         * the release, the sides or the detected tracks change.
         */
        resetMappingToTargets() {
            const targets = this.targetTracks;
            const lastIdx = targets.length ? targets[targets.length - 1].releaseIdx : null;
            this.trackMappingReversed = false;
            this.customMapping = Array.from({ length: this.detectedTracks.length }, (_, i) =>
                targets[i]?.releaseIdx ?? lastIdx ?? i
            );
            this.trackForm = null;   // an open form's row would now map to another track
            this.trackCountMismatch = !!this.selectedRelease &&
                this.activeTrackCount !== targets.length;
        },

        /**
         * Install a detection result.  Detection replaces any hand edits, so the edit
         * state starts over and the ghost markers (Discogs-expected breaks, if any) are new.
         */
        setDetectedTracks(tracks, { expected = [] } = {}) {
            this.detectedTracks = tracks.map(track => ({
                ...track,
                editing: false,
                ignored: false
            }));
            // An open Rename / custom-track form reads customMapping at Save; a detection resets that
            // mapping, so the form would retitle another track.
            this.trackForm = null;
            this.boundariesEdited = false;
            this.editBanner = false;
            this.expectedBoundaries = [...expected];
        },

        /** Forget the edit flag, the banner and the ghost markers */
        resetEditState() {
            this.boundariesEdited = false;
            this.editBanner = false;
            this.expectedBoundaries = [];
        },

        /**
         * Record that the user changed boundaries by hand.  Anything that installs tracks
         * without detection (e.g. imported labels) must call this too, or picking a release
         * re-detects over them.
         */
        markEdited() {
            this.boundariesEdited = true;
            this.boundaryEditCount++;
        },

        /**
         * Re-run guided detection after the release or the sides changed, unless the user
         * hand-edited the boundaries: then keep them and ask (editBanner).
         */
        afterTargetsChanged() {
            if (this.boundariesEdited && this.detectedTracks.length > 0) {
                this.editBanner = true;
                this.clearExpectedMarkers();
                return Promise.resolve(false);
            }
            return this.redetectForTargets();
        },

        /**
         * Snap the boundaries to the Discogs lengths of the chosen sides: guided detection
         * again, replacing hand edits.  An Undo toast puts the previous boundaries back.
         */
        async snapToDiscogs() {
            if (this.analyzing || this.currentFileExporting || !this.selectedRelease || this.targetTracks.length < 1) return;

            const fileId = this.currentFileId;
            const snapshot = this.snapshotEdits();
            const editCount = this.boundaryEditCount;
            this.editBanner = false;

            const ok = await this.redetectForTargets();
            if (this.currentFileId !== fileId) return;
            // The user edited during detection (the reply was dropped): their state stands, even an emptied one
            if (ok) {
                this.notifyUndo('Snapped the boundaries to the Discogs lengths.',
                    () => this.undoSnap(snapshot), { fileId, type: 'success' });
            } else if (this.boundaryEditCount === editCount && this.detectedTracks.length === 0 && snapshot.detectedTracks.length > 0) {
                // Found nothing (redetectForTargets already warned): keep the hand edits rather
                // than leave an empty editor with nothing to undo.
                this.rescanNotice = '';
                await this.restoreSnapshotWithWaveform(snapshot);
            }
        },

        /** Undo of Snap to Discogs: the boundaries, mapping, sides and markers from before */
        async undoSnap(snapshot) {
            this.rescanNotice = '';   // "Placed N tracks" described the snap, not the restored edits
            if (this.waveform || snapshot.detectedTracks.length === 0) {
                this.restoreEdits(snapshot);
            } else {
                // A snap can leave no waveform (it found nothing): build one for the restored tracks
                await this.restoreSnapshotWithWaveform(snapshot);
            }
        },

        /** True when the loaded description belongs to the release now selected and is worth showing. */
        get albumDescriptionVisible() {
            const state = this.albumDescription;
            return !!this.selectedRelease && state.releaseId === this.selectedRelease.id
                && ['loading', 'found', 'none', 'error'].includes(state.status);
        },

        /**
         * Fetch the Wikipedia description of the selected release for the preview. Skipped (no
         * request) when the setting is off. A reply for a release that is no longer selected is
         * ignored. Never touches detection or tracks. Called explicitly, not from a watcher.
         */
        async loadAlbumDescription() {
            const releaseId = this.selectedRelease?.id;
            this.albumDescriptionExpanded = false;
            if (!releaseId || this.config.album_description !== true) {
                this.albumDescription = { releaseId: null, status: 'idle', text: '', title: '', url: '' };
                return;
            }
            this.albumDescription = { releaseId, status: 'loading', text: '', title: '', url: '' };
            let result;
            try {
                const response = await fetch(`/api/release/${releaseId}/description`);
                // A 404 means the release itself can't be loaded; the preview treats it as an error.
                result = response.ok ? await response.json() : { status: 'error' };
            } catch (error) {
                result = { status: 'error' };
            }
            // Stale reply: another release was selected, or the setting was switched off meanwhile.
            if (this.selectedRelease?.id !== releaseId || this.config.album_description !== true) {
                // Dropping the reply of the lookup that still owns the state (release cleared, e.g.
                // by delete track, and about to be restored by Undo) would leave "loading" forever,
                // and restoreEdits skips the reload for the same release id: go back to idle.
                if (this.albumDescription.releaseId === releaseId && this.albumDescription.status === 'loading') {
                    this.albumDescription = { releaseId: null, status: 'idle', text: '', title: '', url: '' };
                }
                return;
            }
            this.albumDescription = {
                releaseId, status: result.status || 'error',
                text: result.text || '', title: result.title || '', url: result.url || ''
            };
        },

        /**
         * "Keep my edits" on the hand-edit banner: the boundaries stay, the mapping
         * follows the new release / sides.
         */
        keepMyEdits() {
            this.editBanner = false;
            this.resetMappingToTargets();
        },

        /**
         * Place exactly as many tracks as the chosen sides have (POST /api/analyze-guided):
         * Discogs lengths where known, side changes as hints.  Resolves true when tracks
         * were placed.
         */
        async redetectForTargets() {
            const targets = this.targetTracks;
            if (targets.length < 1 || !this.currentFileId || this.analyzing || this.currentFileExporting) return false;
            if (targets.length > MAX_GUIDED_TRACKS) {
                this.rescanNotice = `⚠️ The chosen sides hold ${targets.length} tracks; detection places at most ${MAX_GUIDED_TRACKS} at a time.${this.sideChips.length > 1 ? ' Pick a disc or side.' : ''}`;
                this.clearExpectedMarkers();   // they belonged to the previous sides
                return false;
            }

            const fileId = this.currentFileId;
            // A reply is stale if the file, the release or the boundaries changed while it was computed
            const releaseId = this.selectedRelease?.id ?? null;
            const editCount = this.boundaryEditCount;
            const isSuperseded = () => this.currentFileId !== fileId
                || (this.selectedRelease?.id ?? null) !== releaseId
                || this.boundaryEditCount !== editCount;
            let succeeded = false;
            this.analyzing = true;
            this.rescanNotice = '';
            this.processingMessage = 'Placing track boundaries...';
            this.pauseWaveform();

            try {
                const response = await fetch('/api/analyze-guided', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        file_id: fileId,
                        expected_tracks: targets.length,
                        durations: targets.map(track => this.parseTrackDuration(track.duration)),
                        side_breaks: this.sideBreaks(targets)
                    })
                });
                const data = await response.json();

                if (!response.ok || !data.tracks) {
                    throw new Error(data.detail || 'Boundary detection failed');
                }

                if (isSuperseded()) {
                    this.processingMessage = '';
                    this.discardSupersededDetection(fileId, releaseId);
                    return false;
                }

                this.setDetectedTracks(data.tracks, {
                    // Only a length-driven placement has expected breaks to show
                    expected: data.method === 'durations'
                        ? (data.boundaries || []).map(b => b.expected).filter(time => Number.isFinite(time))
                        : []
                });
                this.processingMessage = '';

                const file = this.uploadedFiles.find(f => f.id === fileId);
                if (file) {
                    file.status = 'analyzed';
                }
                this.applyScan(fileId, data);

                if (this.selectedRelease) {
                    this.resetMappingToTargets();
                }

                // initWaveform keeps an existing waveform, and with it the old regions
                this.destroyWaveform();
                if (data.tracks.length === 0) {
                    // No waveform either, or the retry's tracks would get no regions
                    this.notify('No tracks were found in this recording. Try another release or adjust the silence settings.', { type: 'warning' });
                } else {
                    await this.$nextTick();
                    await this.initWaveform();
                }

                if (data.method === 'durations') {
                    const snapped = (data.boundaries || []).filter(b => b.snapped).length;
                    this.rescanNotice = `✅ Placed ${data.tracks.length} tracks from Discogs lengths (${snapped} of ${(data.boundaries || []).length} boundaries snapped to silence).`;
                } else {
                    this.rescanNotice = data.matched
                        ? `✅ Placed ${data.tracks.length} tracks by track count (Discogs lengths unavailable).`
                        : `⚠️ Couldn't find exactly ${targets.length} tracks — closest result is ${data.tracks.length}. Right-click the waveform to add or remove splits manually.`;
                }
                // Nothing found is not a success: the caller must not offer an Undo of it
                succeeded = data.tracks.length > 0;
            } catch (error) {
                console.error('Guided detection failed:', error);
                this.processingMessage = '';
                if (isSuperseded()) {   // the failed run belonged to state the user has since changed
                    this.discardSupersededDetection(fileId, releaseId);
                    return false;
                }
                this.notifyError('Boundary detection failed', error);
                this.clearExpectedMarkers();   // they belonged to the previous sides
                // With no tracks, show the count mismatch and its options instead of an empty mapping
                if (this.selectedRelease) {
                    this.resetMappingToTargets();
                }
            } finally {
                this.analyzing = false;
            }
            return succeeded;
        },

        /**
         * A guided reply arrived after the user changed things.  Same file and release means a
         * hand edit during detection: the edits stay, the ghost markers of the previous sides go
         * and the "adjusted by hand" banner asks what to do (as afterTargetsChanged would).  A
         * different file or release made the reply irrelevant: drop it silently.
         */
        discardSupersededDetection(fileId, releaseId) {
            if (this.currentFileId !== fileId || (this.selectedRelease?.id ?? null) !== releaseId) return;
            this.clearExpectedMarkers();
            this.editBanner = this.detectedTracks.length > 0;
        },

        /**
         * Indices (into `targets`) where a lettered side changes (A2 -> B1 is [2]): the
         * backend anchors each side on a long silence near that point.  Numeric-only
         * positions ("1", "2") never imply a flip.
         */
        sideBreaks(targets) {
            const sideOf = track => /^([A-Za-z]+)/.exec(String(track.position || '').trim())?.[1]?.toUpperCase();
            return targets.flatMap((track, index) => {
                if (!index) return [];
                const before = sideOf(targets[index - 1]);
                const after = sideOf(track);
                return before && after && before !== after ? [index] : [];
            });
        },

        /**
         * The count warning, except while the first detection runs: a pick starts it, and
         * "0 detected" is no finding yet (its Snap to Discogs button would race it too).
         * With tracks present it stays up during a Smart Rescan, whose spinner lives in it.
         */
        get showTrackCountMismatch() {
            return this.trackCountMismatch && (this.detectedTracks.length > 0 || !this.analyzing);
        },

        /**
         * Drop the selected release but keep the search results and the current
         * detection/waveform so another release can be picked.
         */
        changeRelease() {
            // A running detection would install its tracks and markers on a release that is gone;
            // an export of this recording needs its release, and selectRelease is refused meanwhile
            if (this.analyzing || this.currentFileExporting) return;
            this.selectedRelease = null;
            this.trackForm = null;
            this.resetDonors();
            this._pendingPickId = null;   // a card still loading must not bring a release back
            this.selectedSides = [];
            this.suggestedSides = [];
            this.sidesSuggestionReason = '';
            this.sidesTouched = false;
            this.releaseIdLoading = false;   // a pasted lookup in flight is dropped (its call token guards the reset)
            this.trackMappingReversed = false;
            this.trackCountMismatch = false;
            this.customMapping = [];
            this.editBanner = false;
            this.clearExpectedMarkers();   // they belong to the release's lengths
        },

        /**
         * Back to the search card (tracks exist, no release chosen); searches only if it has no results.
         * Without a token the search card is hidden and a search would only fail: open the setup instead.
         */
        tryDiscogsAgain() {
            if (this.analyzing) return;
            if (!this.discogsConfigured) {
                this.setupRequired = true;
                return;
            }
            if (!this.searchQuery.trim()) this.searchQuery = this.cleanFilename(this.currentFile?.filename || '');
            if (this.searchResults.length === 0) this.searchDiscogs();
            this.$nextTick(() => {
                if (typeof document === 'undefined') return;
                document.getElementById('discogs-search')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                document.getElementById('discogs-query')?.focus({ preventScroll: true });
            });
        },

        // ---- Music span (for the result cards' fit indicator) ------------

        /** Record the music span (recording minus lead-in/run-out) of a file */
        applyScan(fileId, scan) {
            const file = this.uploadedFiles.find(f => f.id === fileId);
            if (!file || !(scan.music_end > scan.music_start)) return;
            file.musicDuration = scan.music_end - scan.music_start;
        },

        /**
         * Ask the server whether the background scan finished (it may have completed
         * before this file was selected / the WebSocket connected).
         */
        async fetchScan(fileId) {
            try {
                const response = await fetch(`/api/scan/${fileId}`);
                if (!response.ok) return;
                const data = await response.json();
                if (data.ready) {
                    this.applyScan(fileId, data);
                    this.fetchHum(fileId);
                }
            } catch (error) {
                console.warn('Scan status unavailable:', error);
            }
        },

        // ---- Borrow track lengths from another pressing ----------------

        /** Forget the donor list and any lookup in flight (the release, the file or the tracks changed) */
        resetDonors() {
            this._donorSeq++;
            this.donors = { releaseId: null, status: 'idle', checked: 0, versions: null, budget: DONOR_FETCH_BUDGET, list: [], error: '' };
        },

        /** Offer borrowing when the chosen sides lack some lengths */
        get showBorrowLengths() {
            return !!this.selectedRelease && this.targetTracks.length > 0 &&
                this.releaseDurationInfo({ tracks: this.targetTracks }).status !== 'full';
        },

        get borrowLengthsMessage() {
            const info = this.releaseDurationInfo({ tracks: this.targetTracks });
            return info.status === 'none'
                ? 'This release has no track lengths'
                : `Only ${info.withDuration}/${info.total} tracks have lengths`;
        },

        get donorProgressText() {
            return `Checking other pressings… (${this.donors.checked} of up to ${this.donors.budget})`;
        },

        /** Every pressing the selected release's lengths were borrowed from, in order ({release_id, label, year, country}) */
        get lengthsBorrowedFrom() {
            return this.selectedRelease?.lengthsBorrowedFrom || [];
        },

        /**
         * The lookup's donors recomputed against the release as it is now, for the chosen sides:
         * `matched` = lengths the donor still supplies for chosen-side tracks that have none,
         * `missing` = chosen-side tracks without a length.  Donors that fill nothing are dropped
         * and the rest sorted by fills (the backend's order breaks ties), so a list fetched before
         * a borrow, a hand edit or a side change never shows stale counts.
         */
        get visibleDonors() {
            if (!this.selectedRelease) return [];
            const missingIndexes = new Set(this.targetTracks
                .filter(track => this.parseTrackDuration(track.duration) === null)
                .map(track => track.releaseIdx));
            const chosenIndexes = new Set(this.targetTracks.map(track => track.releaseIdx));
            return this.donors.list
                .map((donor, order) => {
                    const matched = this.donorFills(donor).filter(fill => missingIndexes.has(fill.index)).length;
                    return {
                        donor: {
                            ...donor, matched, missing: missingIndexes.size,
                            compared: this.donorPlacedCount(donor, donor.compared_indexes, chosenIndexes, donor.compared),
                            disagree: this.donorPlacedCount(donor, donor.disagree_indexes, chosenIndexes, donor.disagree)
                        },
                        order
                    };
                })
                .filter(entry => entry.donor.matched > 0)
                // Donors whose lengths agree with the release's own come first, by the `disagree` count
                // recounted above for the chosen sides (only the server knows the lengths of tracks this
                // release already has, so it sends which tracks it compared); then most fills
                .sort((a, b) => (a.donor.disagree > 0) - (b.donor.disagree > 0)
                    || b.donor.matched - a.donor.matched || a.order - b.order)
                .map(entry => entry.donor);
        },

        /**
         * How many of the tracks a donor's index list names (server track indexes, as the keys of
         * `lengths`) are on the chosen sides.  Each is placed by Discogs position through
         * `donorTrackIndex` exactly like a length; one that cannot be placed (split part, unknown
         * position) is skipped.  Without the list (an older reply), the server's own total.
         */
        donorPlacedCount(donor, indexes, chosenIndexes, total) {
            if (!Array.isArray(indexes)) return total;
            return indexes.filter(key => {
                const position = donor.positions?.[key];
                if (position === undefined || position === null) return false;
                return chosenIndexes.has(this.donorTrackIndex(position, key));
            }).length;
        },

        /**
         * The release track (index into `selectedRelease.tracks`) a donor's length belongs to, or -1.
         * The donor's keys index the server's pristine tracklist, which splitting an index track
         * reshapes, so the track is found by Discogs position: the one track with it that is not a
         * split part (`umbrella`; none when the position is empty or shared by several).  `key` is
         * the server index: while nothing was split the tracklist still has the server's shape, and
         * the track at that index with that position is taken directly, which also serves duplicate
         * and empty positions.  Once a part exists that shortcut is off: a shifted index could hold
         * another track that merely shares the position.
         */
        donorTrackIndex(position, key) {
            const tracks = this.selectedRelease?.tracks || [];
            const unshifted = tracks.every(track => !track.umbrella && !track.custom);
            const direct = tracks[Number(key)];
            if (unshifted && direct && direct.position === position) return Number(key);
            if (!position) return -1;
            let found = -1;
            for (let index = 0; index < tracks.length; index++) {
                if (tracks[index].position !== position || tracks[index].umbrella || tracks[index].custom) continue;
                if (found !== -1) return -1;
                found = index;
            }
            return found;
        },

        /** A donor's usable lengths as [{index, length}] on the current tracklist (unparseable or unplaceable ones are left out) */
        donorFills(donor) {
            const fills = [];
            for (const [key, length] of Object.entries(donor.lengths || {})) {
                const position = donor.positions?.[key];
                if (position === undefined || position === null || this.parseTrackDuration(length) === null) continue;
                const index = this.donorTrackIndex(position, key);
                if (index !== -1) fills.push({ index, length });
            }
            return fills;
        },

        /** "fills 4 of 5 missing": the lengths this pressing can supply, out of the lengths the release lacks */
        donorFillText(donor) {
            return `fills ${donor.matched} of ${donor.missing} missing`;
        },

        /** Muted note on a donor whose lengths differ from the ones this release already has; '' when none do */
        donorDisagreeText(donor) {
            if (!(donor?.disagree > 0)) return '';
            return `Lengths differ from this release on ${donor.disagree} of ${donor.compared} track${donor.compared === 1 ? '' : 's'}`;
        },

        /** Said when no pressing fills anything: how far the lookup got, so a spent budget is visible */
        get donorEmptyText() {
            const checked = this.donors.checked;
            if (!(checked > 0)) return 'No other pressing has the missing lengths.';
            const of = this.donors.versions > checked ? ` (of ${this.donors.versions})` : '';
            return checked === 1
                ? `The 1 other pressing checked${of} doesn't have the missing lengths.`
                : `No other pressing has the missing lengths among the ${checked} checked${of}.`;
        },

        /** The newest pressing this release's lengths were borrowed from (no Array.prototype.at: WKWebView before Safari 15.4) */
        lastBorrowedFrom(release) {
            const sources = release?.lengthsBorrowedFrom || [];
            return sources[sources.length - 1];
        },

        borrowedLabel(borrowed) {
            const parts = [borrowed?.label, borrowed?.year, borrowed?.country]
                .filter(part => part !== undefined && part !== null && part !== '');
            return parts.join(', ') || `release ${borrowed?.release_id}`;
        },

        donorTitle(donor) {
            return [donor.label, donor.year, donor.country, donor.format]
                .filter(part => part !== undefined && part !== null && part !== '').join(' · ');
        },

        /** Look for other pressings of the selected release's master that carry the missing lengths */
        async findLengthDonors() {
            const release = this.selectedRelease;
            if (!release || this.donors.status === 'searching') return;
            const sequence = ++this._donorSeq;
            this.donors = {
                releaseId: release.id, status: 'searching', checked: 0, versions: null, budget: DONOR_FETCH_BUDGET, list: [], error: ''
            };
            try {
                const response = await fetch(`/api/release/${release.id}/length-donors`);
                let body = null;
                try { body = await response.json(); } catch (_) { /* non-JSON error body */ }
                // A release, file or Undo change since the request started: the answer is for something else
                if (sequence !== this._donorSeq) return;
                if (!response.ok) throw new Error((body && body.detail) || 'Could not look for other pressings.');
                this.donors = {
                    ...this.donors, status: 'done', list: Array.isArray(body?.donors) ? body.donors : [],
                    // The reply's own counts replace the live progress ones: what was examined, of how many
                    checked: Number.isFinite(body?.checked) ? body.checked : this.donors.checked,
                    versions: Number.isFinite(body?.versions) ? body.versions : null
                };
            } catch (error) {
                if (sequence !== this._donorSeq) return;
                this.donors = {
                    ...this.donors, status: 'error', list: [],
                    error: error.message || 'Could not look for other pressings.'
                };
            }
        },

        /**
         * Copy a donor's lengths onto the selected release's tracks that have none, mark where
         * they came from, and re-run detection (afterTargetsChanged: ask first after hand edits).
         * Copy-on-write: the release object may also be a search result, so it is replaced by an
         * edited copy and Undo puts the original object back.
         */
        applyDonor(donor) {
            const release = this.selectedRelease;
            if (!release || !donor) return;
            if (this.analyzing) {
                this.notify('Wait for track detection to finish before borrowing lengths.', { type: 'warning', timeout: 5000 });
                return;
            }
            if (this.currentFileExporting) {
                this.notify('This recording is exporting. Borrow lengths when the export has finished.', { type: 'warning', timeout: 5000 });
                return;
            }
            // The list belongs to one release: a different one (or none) means a stale click
            if (this.donors.releaseId !== release.id) return;

            // Only tracks of the chosen sides, so the count agrees with "fills N of M missing"
            const chosenIndexes = new Set(this.targetTracks.map(track => track.releaseIdx));
            let filled = 0;
            const tracks = (release.tracks || []).map(track => ({ ...track }));
            for (const { index, length } of this.donorFills(donor)) {
                const track = tracks[index];
                if (!chosenIndexes.has(index)) continue;
                if (this.parseTrackDuration(track.duration) !== null) continue;   // only missing lengths
                track.duration = length;
                filled++;
            }
            if (filled === 0) {
                this.notify('That pressing has no lengths this release is missing.', { type: 'info' });
                return;
            }
            // `borrowId` is compared by Undo instead of object identity: Alpine hands out proxies
            const borrowId = ++this._borrowCount;
            const borrowed = {
                release_id: donor.release_id, label: donor.label, year: donor.year, country: donor.country, borrowId
            };
            const edited = { ...release, tracks, lengthsBorrowedFrom: [...(release.lengthsBorrowedFrom || []), borrowed] };
            const fileId = this.currentFileId;
            // Without lengths the sides were only defaulted (full album).  Now that lengths exist the
            // length fit can pick the real side, unless the user chose sides since (even the same
            // ones as the default): that is theirs.  Mapping state is captured because the sides
            // change what the tracks map to, and Undo must give hand-made mapping back.
            const resuggest = !this.sidesTouched && this.sidesSuggestionReason === 'default';
            const previous = {
                sides: this.selectedSides, suggested: this.suggestedSides, reason: this.sidesSuggestionReason,
                mapping: [...this.customMapping], reversed: this.trackMappingReversed,
                mismatch: this.trackCountMismatch,
                // The tracks that mapping describes: the borrow's own re-detection may replace them
                tracks: this.detectedTracks, trackCount: this.detectedTracks.length
            };
            this.selectedRelease = edited;
            const installed = this.selectedRelease;   // as read back (Alpine's proxy), for the identity check in Undo
            this.resetDonors();
            let sidesChanged = false;
            if (resuggest) {
                this.applySideSuggestion(edited);
                // The mapping depends on the sides only: leave hand-made mapping when they stay
                sidesChanged = previous.sides.length !== this.selectedSides.length
                    || !previous.sides.every(side => this.selectedSides.includes(side));
                if (sidesChanged) this.resetMappingToTargets();
            }
            const resuggestedSides = this.selectedSides;
            this.afterTargetsChanged();   // once, with the new sides
            // The mapping the borrow left: Undo restores the pre-borrow mapping only over exactly this
            const mappingAfterBorrow = { mapping: [...this.customMapping], reversed: this.trackMappingReversed };

            this.notifyUndo(`Borrowed ${filled} track length${filled === 1 ? '' : 's'} from ${this.borrowedLabel(borrowed)}.`, () => {
                // Another release or file replaced the copy since: nothing of this change is left to undo
                if (this.currentFileId !== fileId || this.lastBorrowedFrom(this.selectedRelease)?.borrowId !== borrowId) {
                    this.notify('The release has changed since; the borrowed lengths are no longer applied.', { type: 'info' });
                    return;
                }
                if (this.selectedRelease !== installed) {
                    // The lengths are still applied, but a split, merge, rename or custom track was made
                    // since: putting the old release back would discard that edit
                    this.notify('The release has changed since; this Undo no longer applies.', { type: 'warning', timeout: 6000 });
                    return;
                }
                this.selectedRelease = release;
                this.trackForm = null;   // the Undo re-points the mapping: an open form would save onto another track
                this.resetDonors();
                if (resuggest) {
                    // The suggestion belongs to the release's lengths, which are gone again
                    this.suggestedSides = previous.suggested;
                    this.sidesSuggestionReason = previous.reason;
                    // The sides (and what depends on them) only if the borrow changed them and the user
                    // has not picked sides since, even the very ones the borrow chose
                    if (sidesChanged && !this.sidesTouched && this.sidesEqualSelection(resuggestedSides)) {
                        this.selectedSides = previous.sides;
                        // A dropdown or reverse change made after the borrow is the user's: the saved mapping
                        // is not put over it (the sides did change, so the mapping follows them instead)
                        const mappingUntouched = this.trackMappingReversed === mappingAfterBorrow.reversed
                            && this.customMapping.length === mappingAfterBorrow.mapping.length
                            && this.customMapping.every((entry, row) => Number(entry) === Number(mappingAfterBorrow.mapping[row]));
                        if (mappingUntouched && this.detectedTracks === previous.tracks && this.detectedTracks.length === previous.trackCount) {
                            this.customMapping = previous.mapping;
                            this.trackMappingReversed = previous.reversed;
                            this.trackCountMismatch = previous.mismatch;
                        } else {
                            // Re-detection, a delete or a split replaced the tracks: the saved mapping is for others.
                            // A restored snapshot (another Undo) installs an equal copy, which lands here too:
                            // the mapping is then reset rather than kept, which is safe (never a wrong mapping).
                            // The length check is defence for an in-place splice; those paths drop the release today.
                            // A mapping the user changed since the borrow is reset the same way.
                            this.resetMappingToTargets();
                        }
                    }
                }
                this.afterTargetsChanged();
            }, { fileId, type: 'success' });
        },

        // ---- Index tracks: split a suite into its parts ------------------

        /**
         * Index tracks (suites, classical works) of the selected release: one entry per work,
         * kept as one (a single umbrella track carrying `parts`) or split (its parts as separate
         * tracks, each remembering its `umbrella`).
         */
        get indexTracks() {
            const entries = [];
            (this.selectedRelease?.tracks || []).forEach((track, index) => {
                if (track.parts?.length) {
                    entries.push({ umbrella: track, unfolded: false, index, count: track.parts.length });
                } else if (track.umbrella) {
                    const entry = entries.find(candidate => candidate.unfolded && this.isPartOf(track, candidate.umbrella));
                    if (entry) entry.count++;
                    else entries.push({ umbrella: track.umbrella, unfolded: true, index, count: 1 });
                }
            });
            return entries.map(entry => {
                const parts = entry.umbrella.parts;
                const first = parts[0].position, last = parts[parts.length - 1].position;
                return { ...entry, title: entry.umbrella.title, range: first === last ? first : `${first}\u2013${last}` };
            });
        },

        /** Positions of the umbrella tracks the user split: the server numbers and titles parts from this, never from the job */
        get splitWorks() {
            return this.indexTracks.filter(entry => entry.unfolded).map(entry => entry.umbrella.position);
        },

        /** Remember which works of the selected release are split, so another recording picking it starts split. */
        rememberSplits() {
            const release = this.selectedRelease;
            if (!release?.id) return;
            const positions = this.splitWorks;
            if (positions.length) {
                this._splitMemory[release.id] = { positions, prefix: this.prefixPartTitles !== false, fileId: this.currentFileId };
            }
            else delete this._splitMemory[release.id];
        },

        /**
         * `release`, or a copy of it with the works remembered as split for its id split again
         * (copy-on-write: the object may be a search result).  Works that are already split or no
         * longer have parts are left alone.
         */
        withRememberedSplits(release) {
            const remembered = this._splitMemory[release?.id]?.positions;
            if (!remembered?.length || !Array.isArray(release.tracks)) return release;
            if (!release.tracks.some(track => track.parts?.length && remembered.includes(track.position))) return release;
            const tracks = [];
            for (const track of release.tracks) {
                if (track.parts?.length && remembered.includes(track.position)) {
                    const umbrella = JSON.parse(JSON.stringify(track));
                    tracks.push(...umbrella.parts.map(part => ({ position: part.position, title: part.title, duration: part.duration, umbrella })));
                } else {
                    tracks.push({ ...track });
                }
            }
            return { ...release, tracks };
        },

        /** The first split work's first part as it will be titled, for the prefix checkbox; or ''. */
        get partPrefixExample() {
            const first = this.indexTracks.find(entry => entry.unfolded);
            const part = first?.umbrella.parts[0];
            return part ? this.partDisplayTitle({ title: part.title, umbrella: first.umbrella }) : '';
        },

        /**
         * Replace an index track by its parts (or the parts by the index track), re-detect for the
         * new track count (or ask first after hand edits) and offer Undo.  Copy-on-write like
         * applyDonor: the release object may be a search result, and a later Undo can tell by
         * identity whether this edit is still the current one.
         */
        setIndexUnfolded(entry, unfold) {
            const release = this.selectedRelease;
            if (!release || !entry || entry.unfolded === unfold) return;
            if (this.analyzing || this.currentFileExporting) return;
            const snapshot = {
                sides: [...this.selectedSides],
                all: this.selectedSides.length === this.sideChips.length
            };
            const fileId = this.currentFileId;
            const umbrella = JSON.parse(JSON.stringify(entry.umbrella));
            const replacement = unfold
                ? umbrella.parts.map(part => ({ position: part.position, title: part.title, duration: part.duration, umbrella }))
                : [umbrella];
            const edited = { ...release, tracks: JSON.parse(JSON.stringify(release.tracks)) };
            if (unfold) {
                edited.tracks.splice(entry.index, 1, ...replacement);
            } else {
                // Exactly the tracks of this work, wherever they sit: never a custom track between them
                edited.tracks = edited.tracks.filter(track => !this.isPartOf(track, umbrella));
                edited.tracks.splice(entry.index, 0, umbrella);
            }
            this.selectedRelease = edited;
            const installed = this.selectedRelease;   // as read back (Alpine's proxy), for the identity check below
            this.afterIndexChange(release.id, snapshot.all);
            const sidesAfterEdit = [...this.selectedSides];
            this.rememberSplits();

            // Renames of parts live on the part tracks, which the umbrella replaces again
            const droppedRenames = unfold ? 0 : release.tracks
                .filter(track => this.isPartOf(track, umbrella) && track.renamed).length;
            const droppedNote = droppedRenames
                ? ` ${droppedRenames} part rename${droppedRenames === 1 ? ' was' : 's were'} dropped.` : '';
            this.notifyUndo(unfold
                ? `${umbrella.title}: split into ${umbrella.parts.length} parts.`
                : `${umbrella.title}: kept as one track.${droppedNote}`, () => {
                // A later change of the release (another pick, borrowed lengths, another split) replaced
                // the copy: putting the original back would discard it
                if (this.currentFileId !== fileId || this.selectedRelease !== installed) {
                    this.notify('The release has changed since; this Undo no longer applies.', { type: 'warning', timeout: 6000 });
                    return;
                }
                // The sides come back only if still what this edit left: a choice made since is the user's
                const sidesUnchanged = this.sidesEqualSelection(sidesAfterEdit);
                this.selectedRelease = release;
                if (sidesUnchanged) this.selectedSides = snapshot.sides;
                this.rememberSplits();
                this.afterIndexChange(release.id, false);
            }, { fileId, type: 'success' });
        },

        /** The tracks changed shape: keep only sides that still exist, remap, re-detect (asks first after hand edits). */
        afterIndexChange(releaseId, allSides) {
            this.resetDonors();   // a donor list was fetched for the other shape
            const sides = this.sideChips.map(chip => chip.side);
            const kept = this.selectedSides.filter(side => sides.includes(side));
            this.selectedSides = allSides || !kept.length ? sides : kept;
            this.resetMappingToTargets();
            if (this.selectedRelease?.id === releaseId) this.afterTargetsChanged();
        },

        // ---- Release cards: lengths, sides and fit -----------------------

        parseDiscogsRelease,

        /** Select the exact release the user named by ID or link, skipping search. */
        async openReleaseById() {
            if (this.analyzing || this.releaseIdLoading) return;
            const ref = parseDiscogsRelease(this.releaseIdInput);
            if (!ref) {
                this.releaseIdNotice = 'Paste a Discogs release link (discogs.com/release/…) or type its number, e.g. 2874426.';
                return;
            }
            if (ref.master) {
                this.releaseIdNotice = `That is a master release (all versions of the album). Open it on Discogs, pick the exact pressing you own, and paste that release's link.`;
                return;
            }
            this.releaseIdNotice = '';
            this.releaseIdLoading = true;
            // A pick like a card click: a later pick, Change release or a file switch while
            // this loads clears _pendingPickId, and the reply is then dropped.
            const call = ++this._releaseIdCall;
            const pick = `id:${call}`;
            const fileId = this.currentFileId;
            const superseded = () => this._pendingPickId !== pick || this.currentFileId !== fileId;
            this._pendingPickId = pick;
            try {
                const response = await fetch(`/api/release/${ref.id}`);
                const data = await response.json().catch(() => ({}));
                if (superseded()) return;
                if (!response.ok || !Array.isArray(data.tracks)) {
                    this.releaseIdNotice = response.status === 404
                        ? `Discogs release ${ref.id} was not found (or Discogs is unavailable right now).`
                        : `Couldn't load release ${ref.id}: ${data.detail || 'unknown error'}`;
                    return;
                }
                if (!data.tracks.length) {
                    this.releaseIdNotice = `Release ${ref.id} has no tracklist on Discogs, so it can't guide the splits.`;
                    return;
                }
                this.releaseIdInput = '';
                this.selectRelease({ ...data, detailStatus: 'loaded' });
            } catch (error) {
                if (!superseded()) this.releaseIdNotice = `Couldn't reach the server to load release ${ref.id}.`;
            } finally {
                if (this._pendingPickId === pick) this._pendingPickId = null;
                if (this._releaseIdCall === call) this.releaseIdLoading = false;
            }
        },

        /**
         * Parse a Discogs duration string ("5:24", "1:02:03") into seconds.
         * Returns null when missing/unparseable/zero.
         */
        parseTrackDuration(str) {
            if (!str || typeof str !== 'string') return null;
            const parts = str.trim().split(':');
            if (parts.length < 2 || parts.length > 3) return null;
            if (!parts.every(p => /^\d+$/.test(p))) return null;
            const nums = parts.map(p => parseInt(p, 10));
            const secs = nums.length === 3
                ? nums[0] * 3600 + nums[1] * 60 + nums[2]
                : nums[0] * 60 + nums[1];
            return secs > 0 ? secs : null;
        },

        /**
         * How many of a release's tracks carry a usable length.
         * status: 'full' | 'partial' | 'none'
         */
        releaseDurationInfo(release) {
            const tracks = release?.tracks || [];
            const total = tracks.length;
            const withDuration = tracks.filter(t => this.parseTrackDuration(t.duration) !== null).length;
            let status = 'none';
            if (total > 0 && withDuration === total) status = 'full';
            else if (withDuration > 0) status = 'partial';
            return { total, withDuration, status };
        },

        /**
         * Group a release's tracks by vinyl side (leading letters of the
         * position, e.g. "A1" -> "A").  Tracks without a letter prefix
         * ("1", "2") share a single group with side ''.  Groups keep the
         * order in which they first appear; every track carries its
         * original index in release.tracks as releaseIdx.
         * totalSeconds is null unless every track in the group has a length.
         */
        releaseSides(release) {
            const groups = [];
            const bySide = {};
            (release?.tracks || []).forEach((t, releaseIdx) => {
                const m = /^([A-Za-z]+)/.exec(String(t.position || '').trim());
                const side = m ? m[1].toUpperCase() : '';
                if (!bySide[side]) {
                    bySide[side] = { side, tracks: [], totalSeconds: 0 };
                    groups.push(bySide[side]);
                }
                const g = bySide[side];
                g.tracks.push({ ...t, releaseIdx });
                const secs = this.parseTrackDuration(t.duration);
                g.totalSeconds = (g.totalSeconds !== null && secs !== null) ? g.totalSeconds + secs : null;
            });
            return groups;
        },

        /** Short "A·4  B·5" summary of a release's sides */
        sidesSummary(release) {
            return this.releaseSides(release)
                .map(g => `${this.sideLabel(g.side)}·${g.tracks.length}`)
                .join('  ');
        },

        /** Display label for a side key */
        sideLabel(side) {
            return side === '' ? 'All' : side;
        },

        /**
         * Search results after applying the "only with track lengths" filter.
         * Discogs relevance order is preserved until every tracklist is in; then
         * releases that fit the recording come first (stable within each group).
         */
        get filteredResults() {
            // Unloaded (tracks null) and failed results stay visible: the
            // filter only hides releases KNOWN to lack full lengths.
            const shown = this.onlyWithLengths
                ? this.searchResults.filter(r => !r.tracks || this.releaseDurationInfo(r).status === 'full')
                : this.searchResults;
            if (!this.detailsSettled) return shown;
            return [
                ...shown.filter(r => this.cardFit(r)?.state === 'fit'),
                ...shown.filter(r => this.cardFit(r)?.state !== 'fit')
            ];
        },

        /**
         * Scope presets for a release's sides: "Full album" plus one per disc
         * (sides pair up in order: A/B = disc 1, C/D = disc 2 ...).
         * Disc presets only exist when the release has more than 2 sides.
         */
        presetsFor(groups) {
            if (groups.length <= 1) return [];
            const sum = gs => gs.every(g => g.totalSeconds !== null)
                ? gs.reduce((t, g) => t + g.totalSeconds, 0) : null;
            const make = (label, gs) => ({
                label,
                sides: gs.map(g => g.side),
                trackCount: gs.reduce((t, g) => t + g.tracks.length, 0),
                totalSeconds: sum(gs)
            });
            const presets = [make('Full album', groups)];
            if (groups.length > 2) {
                for (let i = 0; i < groups.length; i += 2) {
                    const gs = groups.slice(i, i + 2);
                    presets.push(make(`Disc ${i / 2 + 1} (${gs.map(g => g.side).join('/')})`, gs));
                }
            }
            return presets;
        },

        /**
         * Human label for a set of sides, matching the scope presets
         * ("Full album", "Disc 2 (C/D)"); falls back to "Side A" / "Sides A+B".
         */
        scopeLabel(release, sides) {
            const groups = this.releaseSides(release);
            if (groups.length <= 1 || sides.length === groups.length) return 'Full album';
            const preset = this.presetsFor(groups).find(p =>
                p.sides.length === sides.length && p.sides.every(k => sides.includes(k)));
            if (preset) return preset.label;
            const names = sides.map(k => this.sideLabel(k));
            return names.length === 1 ? `Side ${names[0]}` : `Sides ${names.join('+')}`;
        },

        /**
         * How well a loaded release fits the current file's music length.
         * Returns null when unknown (tracks not loaded, no lengths, no file
         * length yet), else
         *   { state: 'fit', label, scopeSeconds, fileSeconds, usesMusic, diff }
         *   { state: 'nofit', fullSeconds, fileSeconds, usesMusic }
         */
        cardFit(release) {
            if (!release?.tracks) return null;
            const music = this.currentFile?.musicDuration;
            const usesMusic = music > 0;
            const fileSeconds = usesMusic ? music : this.currentFile?.duration;
            if (!(fileSeconds > 0)) return null;

            const groups = this.releaseSides(release);
            if (!groups.length) return null;
            const sumOf = sides => {
                const gs = groups.filter(g => sides.includes(g.side));
                return gs.every(g => g.totalSeconds !== null)
                    ? gs.reduce((t, g) => t + g.totalSeconds, 0) : null;
            };

            const fullSeconds = sumOf(groups.map(g => g.side));
            // suggestSides() has no candidates for single-sided releases.
            const suggestion = groups.length <= 1
                ? { sides: groups.map(g => g.side), matched: fullSeconds !== null && Math.abs(fullSeconds - fileSeconds) / fileSeconds <= SIDE_FIT_TOLERANCE }
                : this.suggestSides(release, fileSeconds);

            if (suggestion.matched) {
                const scopeSeconds = sumOf(suggestion.sides);
                if (scopeSeconds !== null) {
                    return {
                        state: 'fit',
                        label: this.scopeLabel(release, suggestion.sides),
                        scopeSeconds,
                        fileSeconds,
                        usesMusic,
                        diff: Math.abs(scopeSeconds - fileSeconds) / fileSeconds
                    };
                }
            }
            if (fullSeconds === null) return null;
            return { state: 'nofit', fullSeconds, fileSeconds, usesMusic };
        },

        /** Card text for a fit result ('' when unknown) */
        fitText(fit) {
            if (!fit) return '';
            const what = fit.usesMusic ? 'music' : 'file';
            if (fit.state === 'fit') {
                return `${fit.label} ${this.formatDuration(fit.scopeSeconds)} · your ${what} ${this.formatDuration(fit.fileSeconds)} ✓`;
            }
            return `Lengths don't fit this file (full album ${this.formatDuration(fit.fullSeconds)} vs ${what} ${this.formatDuration(fit.fileSeconds)})`;
        },

        /** Id of the single closest fit, once all details are in (else null) */
        get bestFitId() {
            if (!this.detailsSettled) return null;
            let best = null;
            for (const r of this.searchResults) {
                const fit = this.cardFit(r);
                if (fit?.state === 'fit' && (best === null || fit.diff < best.diff)) {
                    best = { id: r.id, diff: fit.diff };
                }
            }
            return best ? best.id : null;
        },

        /**
         * Decide which side(s) the recording most likely contains.
         *
         * Candidates are every contiguous run of sides in release order
         * (A, B, A-B, B-C, A-D ...) whose total length is fully known.  The
         * run closest to the recording length wins if within SIDE_FIT_TOLERANCE.
         * Near-ties (within SIDE_FIT_TIE) prefer the full album, then a
         * disc-aligned run (even start index, even length), then anything else.
         *
         * usedSides lists sides already claimed for the same release by other
         * recordings; overlapping runs are skipped unless nothing else is
         * left.  With no length match, the default is the first disc-aligned
         * run of unused sides when some are used, otherwise the full album.
         *
         * Returns { sides: [keys], matched: bool, reason: 'length'|'default'|'single' }.
         */
        suggestSides(release, recordingSeconds, usedSides = []) {
            const groups = this.releaseSides(release);
            const keys = groups.map(g => g.side);
            const n = groups.length;
            if (n <= 1) {
                return { sides: keys, matched: false, reason: 'single' };
            }

            const runs = [];
            for (let i = 0; i < n; i++) {
                let total = 0;
                for (let j = i; j < n; j++) {
                    total = (total !== null && groups[j].totalSeconds !== null)
                        ? total + groups[j].totalSeconds : null;
                    const len = j - i + 1;
                    runs.push({
                        sides: keys.slice(i, j + 1),
                        total,
                        rank: len === n ? 0 : (i % 2 === 0 && len % 2 === 0 ? 1 : 2)
                    });
                }
            }

            const used = new Set(usedSides);
            const free = runs.filter(r => !r.sides.some(k => used.has(k)));
            const pool = free.length ? free : runs;

            if (recordingSeconds > 0) {
                const scored = pool
                    .filter(r => r.total !== null)
                    .map(r => ({ ...r, diff: Math.abs(r.total - recordingSeconds) / recordingSeconds }));
                if (scored.length) {
                    const bestDiff = Math.min(...scored.map(r => r.diff));
                    if (bestDiff <= SIDE_FIT_TOLERANCE) {
                        const near = scored
                            .filter(r => r.diff <= bestDiff + SIDE_FIT_TIE)
                            .sort((x, y) => x.rank - y.rank || x.diff - y.diff);
                        return { sides: near[0].sides, matched: true, reason: 'length' };
                    }
                }
            }

            // No length match: prefer the first disc of still-unused sides.
            if (used.size > 0 && free.length) {
                const aligned = free.find(r => r.rank === 1 && r.sides.length === 2);
                if (aligned) {
                    return { sides: aligned.sides, matched: false, reason: 'default' };
                }
                const firstFree = keys.find(k => !used.has(k));
                if (firstFree !== undefined) {
                    return { sides: [firstFree], matched: false, reason: 'default' };
                }
            }

            return { sides: keys, matched: false, reason: 'default' };
        },

        /**
         * Reverse track mapping order
         */
        reverseMapping() {
            if (this.analyzing) return;
            this.trackForm = null;   // an open form's row is about to map to another track
            this.trackMappingReversed = !this.trackMappingReversed;

            if (this.trackMappingReversed) {
                // Reverse within the chosen sides' tracks (indices into selectedRelease.tracks)
                const targets = this.targetTracks;
                const numTracks = this.detectedTracks.length;
                this.customMapping = Array.from({ length: numTracks }, (_, i) => {
                    if (!targets.length) return numTracks - 1 - i;
                    const target = Math.min(Math.max(numTracks - 1 - i, 0), targets.length - 1);
                    return targets[target].releaseIdx;
                });
            } else {
                this.resetMappingToTargets();
            }
        },

        /**
         * Update custom mapping when user changes dropdown
         */
        updateCustomMapping() {
            if (this.analyzing) return;   // the select is disabled while detecting; see toggleTrackIgnored
            this.trackMappingReversed = false;
        },

        /**
         * Map detected track idx to release track dtIdx (the row's dropdown).  The dropdown is
         * disabled while detecting, which would replace the mapping anyway.
         */
        setMapping(idx, value) {
            if (this.analyzing) return;
            this.trackForm = null;   // the form was opened for the track this row used to map to
            const mapping = [...this.customMapping];
            mapping[idx] = Number(value);
            this.customMapping = mapping;
            this.updateCustomMapping();
        },

        /** Release track mapped to detected track idx, or null (no release / unmapped) */
        mappedTrack(idx) {
            if (!this.selectedRelease || !(idx >= 0)) return null;
            const releaseIdx = Number(this.customMapping[idx]);
            if (!Number.isInteger(releaseIdx)) return null;
            return this.selectedRelease.tracks?.[releaseIdx] || null;
        },

        /* ---- Custom tracks and renames ----
         * The user's own tracks and renamed titles live in selectedRelease.tracks (flagged `custom` /
         * `renamed`) and ride along in the export request as `custom_tracks`.  Every edit swaps in a
         * modified deep copy: the release object may be a search result or cached elsewhere, and an
         * Undo can tell by identity whether its copy is still the current one.  Cuts and detection
         * are never touched. */

        /** Sort key of a vinyl position: [side, number, sub-track]; mirrors position_sort_key in metadata_handler.py. */
        positionKey(position) {
            const match = /^([A-Z]+)(\d+)(?:[.\-](\d+))?/.exec(String(position || ''));
            return match ? [match[1], Number(match[2]), Number(match[3] || 0)] : [String(position || ''), 0, 0];
        },

        comparePositionKeys(a, b) {
            return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] - b[1]) || (a[2] - b[2]);
        },

        /** A typed position as stored: trimmed, side letters upper-case, a suffix letter left as typed (B4a). */
        normalizePosition(text) {
            return String(text || '').trim().replace(/^[A-Za-z]+/, letters => letters.toUpperCase());
        },

        /** True when `track` is a part of the split work `umbrella` (the same work: position and title). */
        isPartOf(track, umbrella) {
            return !!track?.umbrella && track.umbrella.position === umbrella.position && track.umbrella.title === umbrella.title;
        },

        /**
         * Index at which a track with this position goes: after the last track that sorts at or before it,
         * and never inside a split work.  The parts of a work are one run (the server holds the work as one
         * track, which a new track sorts before or after), so a position that falls among them goes after
         * the whole run; merging the work back then takes exactly its parts.  A part sorts by its work's
         * position, as the server sorts the one umbrella track (`with_custom_tracks`): A3a goes after a work
         * at A3 whose parts are A3.1-A3.3, folded or split, so the numbering agrees.
         */
        sortedInsertIndex(tracks, position) {
            const key = this.positionKey(position);
            let at = 0;
            tracks.forEach((track, i) => {
                const sortPosition = track.umbrella ? track.umbrella.position : track.position;
                if (this.comparePositionKeys(this.positionKey(sortPosition), key) <= 0) at = i + 1;
            });
            const work = tracks[at - 1]?.umbrella;
            while (work && this.isPartOf(tracks[at], work)) at++;
            return at;
        },

        /** Every position the release uses, index-track parts included. */
        releasePositions(release = this.selectedRelease) {
            const used = new Set();
            for (const track of release?.tracks || []) {
                used.add(track.position);
                // A split work's umbrella shares its first part's position: still taken, or a merge would
                // leave two tracks there and the server would rename the whole work
                if (track.umbrella) used.add(track.umbrella.position);
                for (const part of track.parts || []) used.add(part.position);
            }
            return used;
        },

        /** Next free position on the side of the row above (else this row's own track): B5 after B4. */
        suggestCustomPosition(idx) {
            const anchor = this.mappedTrack(idx - 1) || this.mappedTrack(idx) || this.selectedRelease?.tracks?.[0];
            const match = /^([A-Z]+)(\d+)/.exec(anchor?.position || '');
            const side = match ? match[1] : 'A';
            const used = this.releasePositions();
            let next = (match ? Number(match[2]) : 0) + 1;
            while (used.has(`${side}${next}`)) next++;
            return `${side}${next}`;
        },

        /** Mapping dropdown handler: "Custom track..." opens the form and leaves the mapping alone; anything else maps the row. */
        onMappingSelect(idx, select) {
            if (select.value !== CUSTOM_TRACK_OPTION) return this.setMapping(idx, select.value);
            select.value = String(this.customMapping[idx]);
            this.openTrackForm(idx, 'add');
        },

        /** Open the inline form for row idx: 'add' a custom track, or 'edit' (rename / remove) the mapped one. */
        openTrackForm(idx, mode) {
            if (!this.selectedRelease || this.currentFileExporting || this.analyzing) return;
            if (this.trackForm && this.trackForm.idx === idx && this.trackForm.mode === mode &&
                this.trackForm.fileId === this.currentFileId) { this.trackForm = null; return; }
            const mapped = this.mappedTrack(idx);
            if (mode === 'edit' && !mapped) return;
            // A folded index track keeps its title in its parts' umbrella copy once split, so a rename
            // there would reach the export only while it stays folded: ask for the split first.
            if (mode === 'edit' && mapped.parts?.length) {
                this.notify('Split this index track into its parts to rename a movement.', { type: 'info', timeout: 5000 });
                return;
            }
            // Rows (their detected-track numbers) that also use the entry being edited. A renamed title
            // would show on all of them, so a shared entry saves a new custom track for this row instead.
            const sharedWith = mode === 'edit' ? this.otherRowsOnTrack(idx) : [];
            this.trackForm = {
                fileId: this.currentFileId, idx, mode, error: '', sharedWith,
                originalPosition: mode === 'edit' ? mapped.position : '',
                position: mode === 'add' || sharedWith.length ? this.suggestCustomPosition(idx) : mapped.position,
                title: mode === 'add' ? '' : mapped.title
            };
            // The position is what a new track needs first; a rename starts on the title
            this.focusLater(mode === 'add' ? `tf-pos-${idx}` : `tf-title-${idx}`);
        },

        /** Focus an element by id once Alpine has rendered it (no-op without a document). */
        focusLater(id) {
            this.$nextTick(() => {
                if (typeof document === 'undefined') return;
                const element = document.getElementById(id);
                if (!element) return;
                element.focus();
                // x-show may only reveal the form after this tick, and a hidden element cannot take focus
                if (document.activeElement !== element && typeof requestAnimationFrame === 'function') {
                    requestAnimationFrame(() => element.focus());
                }
            });
        },

        /** Back to the control the form came from: the dropdown for a new track, else the Rename button. */
        focusRowControl(idx, mode) {
            this.focusLater(mode === 'add' ? `map-select-${idx}` : `rename-track-${idx}`);
        },

        /** Numbers of the other, non-ignored detected tracks mapped to the same release entry as row idx. */
        otherRowsOnTrack(idx) {
            const releaseIdx = Number(this.customMapping[idx]);
            const numbers = [];
            this.customMapping.forEach((mapped, i) => {
                if (i !== idx && Number(mapped) === releaseIdx && !this.detectedTracks[i]?.ignored) {
                    numbers.push(this.detectedTracks[i].number);
                }
            });
            return numbers;
        },

        /** The edit form's position field is only editable for a custom track or a new track for a shared row. */
        trackFormPositionLocked() {
            const form = this.trackForm;
            if (!form || form.mode === 'add' || form.sharedWith?.length) return false;
            return !this.mappedTrack(form.idx)?.custom;
        },

        /** Note under the edit form explaining a shared track. */
        sharedTrackNote() {
            const numbers = this.trackForm?.sharedWith || [];
            if (!numbers.length) return '';
            return `Also used by ${numbers.length === 1 ? 'track' : 'tracks'} ${numbers.join(', ')}. Save adds a new track for this row only.`;
        },

        /** Cancel / Escape: close the form and give the focus back to the row. */
        closeTrackForm() {
            const form = this.trackForm;
            this.trackForm = null;
            if (form) this.focusRowControl(form.idx, form.mode);
        },

        /** True when the form belongs to row idx of the file in the editor. */
        trackFormShown(idx) {
            return !!this.trackForm && this.trackForm.idx === idx && this.trackForm.fileId === this.currentFileId;
        },

        /** Form Add / Save button (Enter in a field submits the form). */
        submitTrackForm() {
            const form = this.trackForm;
            if (!form) return;
            const releaseIdx = Number(this.customMapping[form.idx]);
            const normalizedPosition = this.normalizePosition(form.position);
            let error;
            if (form.mode === 'add' || form.sharedWith?.length) {
                error = this.addCustomTrack(form.idx, form.position, form.title);
            } else if (this.mappedTrack(form.idx)?.custom && normalizedPosition !== form.originalPosition) {
                error = this.editCustomTrack(releaseIdx, form.position, form.title);
            } else {
                error = this.renameTrack(releaseIdx, form.title);
            }
            this.finishTrackForm(form, error);
        },

        /** Show a form's error and keep it open, or close it and return the focus to its row. */
        finishTrackForm(form, error) {
            form.error = error;
            if (error) return;
            this.trackForm = null;
            this.focusRowControl(form.idx, form.mode);
        },

        /** "Rename all N" on a shared track: retitle the shared entry. */
        renameAllSharedTracks() {
            const form = this.trackForm;
            if (!form) return;
            this.finishTrackForm(form, this.renameTrack(Number(this.customMapping[form.idx]), form.title));
        },

        /** Reset the mapped track's title to the Discogs one (edit form). */
        resetTrackTitle() {
            const form = this.trackForm;
            if (!form) return;
            this.finishTrackForm(form, this.resetRenamedTrack(Number(this.customMapping[form.idx])));
        },

        /** Remove the custom track mapped to the form's row (edit form). */
        removeFormTrack() {
            const form = this.trackForm;
            if (!form) return;
            this.finishTrackForm(form, this.removeCustomTrack(Number(this.customMapping[form.idx]), form.idx));
        },

        /** Why a custom-track edit cannot run now, or ''. */
        trackEditBlockedReason() {
            return !this.selectedRelease || this.currentFileExporting || this.analyzing ? 'Not available right now.' : '';
        },

        /** Validation message for a typed custom position and title, or ''. */
        customTrackProblem(position, title) {
            if (!POSITION_RE.test(position)) return 'Position needs a side letter and a number, like B5.';
            return this.customTitleProblem(title);
        },

        /** Validation message for a typed custom or renamed title (already trimmed), or ''. */
        customTitleProblem(title) {
            if (!title) return 'Enter a title.';
            if (title.length > CUSTOM_TITLE_MAX) return `Keep the title under ${CUSTOM_TITLE_MAX} characters.`;
            if (CONTROL_CHARACTER_RE.test(title)) return 'The title cannot contain tabs, line breaks or other control characters.';
            return '';
        },

        /** The server takes at most MAX_CUSTOM_TRACKS custom and renamed entries: renames count too. */
        customLimitMessage() {
            return `Custom and renamed tracks are limited to ${MAX_CUSTOM_TRACKS} per release.`;
        },

        /** What an Undo of a release edit puts back. */
        releaseEditSnapshot() {
            return { fileId: this.currentFileId, release: this.selectedRelease, mapping: [...this.customMapping],
                reversed: this.trackMappingReversed, sides: [...this.selectedSides] };
        },

        /** Swap in a modified deep copy of the release (never mutate the possibly shared object). */
        editReleaseCopy(change) {
            const edited = JSON.parse(JSON.stringify(this.selectedRelease));
            change(edited);
            this.selectedRelease = edited;
            this.resetDonors();   // borrowed-length donors are keyed by track index
        },

        /**
         * Undo toast for a release edit.  It puts the previous release back only while that edit is still
         * the current one (identity as read back: Alpine hands out proxies), else it refuses.  A rename
         * changes no mapping or sides, so its Undo restores the release alone.  With `restoreMapping` (add,
         * move, remove: they re-point rows and may add a side) the mapping and the reversed flag come back
         * only while the same detected tracks still carry exactly the mapping the edit left, else the
         * mapping is rebuilt for the restored release; the sides only if the user has not picked others.
         */
        offerTrackUndo(message, before, { restoreMapping = false } = {}) {
            const installed = this.selectedRelease;
            const left = { tracks: this.detectedTracks, count: this.detectedTracks.length,
                mapping: [...this.customMapping], sides: [...this.selectedSides] };
            this.notifyUndo(message, () => {
                if (this.selectedRelease !== installed) {
                    this.notify(RELEASE_CHANGED_NOTICE, { type: 'warning', timeout: 6000 });
                    return;
                }
                const sidesUnchanged = this.sidesEqualSelection(left.sides);
                const mappingUnchanged = this.detectedTracks === left.tracks && this.detectedTracks.length === left.count
                    && this.customMapping.length === left.mapping.length
                    && this.customMapping.every((mapped, row) => Number(mapped) === left.mapping[row]);
                this.selectedRelease = before.release;
                this.trackForm = null;
                this.resetDonors();
                if (restoreMapping) {
                    if (sidesUnchanged) this.selectedSides = before.sides;
                    const { sides, kept } = this.keepExistingSides();
                    if (!kept.length || kept.length !== this.selectedSides.length) this.selectedSides = kept.length ? kept : sides;
                    if (mappingUnchanged) {
                        this.customMapping = before.mapping;
                        this.trackMappingReversed = before.reversed;
                    } else {
                        this.resetMappingToTargets();
                    }
                }
                this.afterReleaseEdit();
            }, { fileId: before.fileId, type: 'success' });
        },

        /** Targets changed shape without re-detecting: refresh the count flag. */
        afterReleaseEdit() {
            this.trackCountMismatch = !!this.selectedRelease && this.activeTrackCount !== this.targetTracks.length;
        },

        /** Keep only sides the release still has (all of them when none is left). */
        keepExistingSides() {
            const sides = this.sideChips.map(chip => chip.side);
            const kept = this.selectedSides.filter(side => sides.includes(side));
            return { sides, kept };
        },

        /** Returns an error message, or '' when row idx now maps to the new custom track. */
        addCustomTrack(idx, positionText, titleText) {
            const blocked = this.trackEditBlockedReason();
            if (blocked) return blocked;
            const position = this.normalizePosition(positionText);
            const title = String(titleText || '').trim();
            const problem = this.customTrackProblem(position, title);
            if (problem) return problem;
            if (this.releasePositions().has(position)) return `${position} is already on this release.`;
            if (this.customTracksPayload().length >= MAX_CUSTOM_TRACKS) return this.customLimitMessage();

            const before = this.releaseEditSnapshot();
            const at = this.sortedInsertIndex(this.selectedRelease.tracks, position);
            this.editReleaseCopy(release => release.tracks.splice(at, 0, { position, title, duration: '', custom: true }));
            const mapping = this.customMapping.map(mapped => (Number(mapped) >= at ? Number(mapped) + 1 : Number(mapped)));
            mapping[idx] = at;
            this.customMapping = mapping;
            this.trackMappingReversed = false;
            const side = this.positionKey(position)[0];
            if (!this.selectedSides.includes(side) && this.sideChips.some(chip => chip.side === side)) {
                this.selectedSides = [...this.selectedSides, side];
            }
            this.afterReleaseEdit();
            this.offerTrackUndo(`Added ${position} · ${title}.`, before, { restoreMapping: true });
            return '';
        },

        /** Give release track releaseIdx a new title (or reset it when it equals the Discogs one). */
        renameTrack(releaseIdx, titleText) {
            const track = this.selectedRelease?.tracks?.[releaseIdx];
            if (!track || this.trackEditBlockedReason()) return 'Not available right now.';
            if (track.parts?.length) return 'Split this index track into its parts to rename a movement.';
            const title = String(titleText || '').trim();
            const titleProblem = this.customTitleProblem(title);
            if (titleProblem) return titleProblem;
            if (title === track.title) return '';
            // The export names each renamed track by its Discogs position; the server refuses shapes it
            // cannot place, so refuse here rather than fail the export
            if (!POSITION_RE.test(track.position)) return `Position ${track.position || '(none)'} can't be renamed: it needs a side letter and a number, like B5.`;
            if (!track.renamed && !track.custom && this.customTracksPayload().length >= MAX_CUSTOM_TRACKS) return this.customLimitMessage();
            const before = this.releaseEditSnapshot();
            this.editReleaseCopy(release => {
                const entry = release.tracks[releaseIdx];
                if (!entry.custom) {
                    entry.originalTitle = entry.originalTitle ?? entry.title;
                    if (title !== entry.originalTitle) entry.renamed = true;
                    else { delete entry.renamed; delete entry.originalTitle; }
                }
                entry.title = title;
            });
            this.offerTrackUndo(`Renamed ${track.position} to “${title}”.`, before);
            return '';
        },

        /**
         * Give a custom track a new position and title in one edit: it moves to its sorted place, every row
         * keeps pointing at the same track, sides follow. Returns an error message, or ''.
         */
        editCustomTrack(releaseIdx, positionText, titleText) {
            const tracks = this.selectedRelease?.tracks || [];
            const track = tracks[releaseIdx];
            if (!track?.custom || this.trackEditBlockedReason()) return 'Not available right now.';
            const position = this.normalizePosition(positionText);
            const title = String(titleText || '').trim();
            const problem = this.customTrackProblem(position, title);
            if (problem) return problem;
            const takenByOthers = this.releasePositions();
            takenByOthers.delete(track.position);
            if (takenByOthers.has(position)) return `${position} is already on this release.`;

            const before = this.releaseEditSnapshot();
            // order[newIndex] = oldIndex: the other entries keep their order, this one goes to its sorted place.
            const order = tracks.map((_, i) => i).filter(i => i !== releaseIdx);
            const at = this.sortedInsertIndex(order.map(oldIdx => tracks[oldIdx]), position);
            order.splice(at, 0, releaseIdx);
            this.editReleaseCopy(release => {
                const entry = release.tracks[releaseIdx];
                entry.position = position;
                entry.title = title;
                release.tracks = order.map(oldIdx => release.tracks[oldIdx]);
            });
            this.customMapping = this.customMapping.map(mapped => order.indexOf(Number(mapped)));
            const { sides, kept } = this.keepExistingSides();
            const side = this.positionKey(position)[0];
            if (!kept.includes(side) && sides.includes(side)) kept.push(side);
            this.selectedSides = kept.length ? kept : sides;
            this.afterReleaseEdit();
            this.offerTrackUndo(`Moved ${track.position} to ${position} · ${title}.`, before, { restoreMapping: true });
            return '';
        },

        /** Put a renamed Discogs track's title back. */
        resetRenamedTrack(releaseIdx) {
            const track = this.selectedRelease?.tracks?.[releaseIdx];
            if (!track?.renamed || this.trackEditBlockedReason()) return 'Not available right now.';
            const before = this.releaseEditSnapshot();
            this.editReleaseCopy(release => {
                const entry = release.tracks[releaseIdx];
                entry.title = entry.originalTitle;
                delete entry.originalTitle;
                delete entry.renamed;
            });
            this.offerTrackUndo(`${track.position} is back to “${track.originalTitle}”.`, before);
            return '';
        },

        /** Remove a custom track no other row maps to; row idx falls back to the track before it. */
        removeCustomTrack(releaseIdx, idx) {
            const track = this.selectedRelease?.tracks?.[releaseIdx];
            if (!track?.custom || this.trackEditBlockedReason()) return 'Not available right now.';
            const others = this.customMapping.some((mapped, i) => i !== idx && Number(mapped) === releaseIdx &&
                !this.detectedTracks[i]?.ignored);
            if (others) return `Another track is mapped to ${track.position}. Map it elsewhere first.`;
            const before = this.releaseEditSnapshot();
            this.editReleaseCopy(release => release.tracks.splice(releaseIdx, 1));
            this.customMapping = this.customMapping.map(mapped =>
                Number(mapped) === releaseIdx ? Math.max(releaseIdx - 1, 0) : Number(mapped) > releaseIdx ? Number(mapped) - 1 : Number(mapped));
            const { sides, kept } = this.keepExistingSides();
            this.selectedSides = kept.length ? kept : sides;
            this.afterReleaseEdit();
            this.offerTrackUndo(`Removed ${track.position} · ${track.title}.`, before, { restoreMapping: true });
            return '';
        },

        /** What the export needs to rebuild the custom and renamed entries: [{position, title}], one per position. */
        customTracksPayload(release = this.selectedRelease) {
            const seen = new Set();
            const payload = [];
            for (const track of release?.tracks || []) {
                if ((track.custom || track.renamed) && !seen.has(track.position)) {
                    seen.add(track.position);
                    payload.push({ position: track.position, title: track.title });
                }
            }
            return payload;
        },

        /**
         * Title as it will be exported: a split index-track part (it has `umbrella`) reads
         * "Work: Part" while prefixPartTitles is on.  Mirrors MetadataHandler._part_title
         * (a part already starting with the work title, case-insensitively, is kept as is;
         * empty titles fall back to the other one).
         */
        partDisplayTitle(track) {
            const partTitle = String(track?.title ?? '');
            const workTitle = String(track?.umbrella?.title ?? '');
            if (!track?.umbrella || !this.prefixPartTitles) return partTitle || workTitle;
            if (!workTitle || partTitle.toLowerCase().startsWith(workTitle.toLowerCase())) return partTitle || workTitle;
            return partTitle ? `${workTitle}: ${partTitle}` : workTitle;
        },

        /** Label of a release track in the mapping dropdown: "B5 - Title", marked when custom or renamed */
        trackOptionLabel(releaseTrack) {
            const mark = releaseTrack.custom ? ' (custom)' : releaseTrack.renamed ? ' (renamed)' : '';
            return `${releaseTrack.position} - ${this.partDisplayTitle(releaseTrack)}${mark}`;
        },

        /** Discogs length (seconds) of the track mapped to row idx, or null */
        discogsLength(idx) {
            const mapped = this.mappedTrack(idx);
            return mapped ? this.parseTrackDuration(mapped.duration) : null;
        },

        /** Detected minus Discogs length in seconds, or null when either is unknown */
        trackDelta(track, idx) {
            const discogsSeconds = this.discogsLength(idx);
            if (discogsSeconds === null || discogsSeconds === undefined || !Number.isFinite(track.duration)) return null;
            return track.duration - discogsSeconds;
        },

        /**
         * Delta colours.  On the card background (#FAF9F6) the text contrast is 5.1:1 for good,
         * 5.4:1 for warn and 6.2:1 for bad; the sign and the number carry the meaning too.
         */
        deltaColor(delta) {
            if (delta === null || delta === undefined) return '#5E5E5A';
            const magnitude = Math.abs(delta);
            if (magnitude <= DELTA_GOOD_S) return '#0B7A55';
            if (magnitude <= DELTA_WARN_S) return '#8A5F00';
            return '#B3261E';
        },

        deltaText(delta) {
            if (delta === null || delta === undefined) return '—';
            return `${delta < 0 ? '−' : '+'}${Math.round(Math.abs(delta))}s`;
        },

        /** Swatch colour of a table row: the colour of its waveform region */
        trackSwatchColor(track, idx) {
            return this.getTrackColor(idx, track.ignored);
        },

        /** End of the recording in seconds (Infinity while it is not known yet) */
        recordingEnd() {
            return this.playDuration || this.currentFile?.duration || Infinity;
        },

        /**
         * Why a typed Start/End/Length would break the track table, or '' when it is fine.
         * Typing is held to a stricter rule than dragging (which clamps): a typo such as End "5"
         * on a track starting at 10 must be refused, not turned into a 1 s track, and an edit
         * must not squeeze a neighbour below MIN_TRACK_LENGTH.  start/end are already capped.
         */
        typedBoundsProblem(idx, start, end, which = 'end') {
            const track = this.detectedTracks[idx];
            const previous = this.detectedTracks[idx - 1];
            const next = this.detectedTracks[idx + 1];
            if (end <= start) {
                return which === 'start'
                    ? `Track ${track.number}: the start must be before its end.`
                    : `Track ${track.number}: the end must be after its start.`;
            }
            if (end - start < MIN_TRACK_LENGTH - 1e-6) {
                return `Track ${track.number} must last at least ${MIN_TRACK_LENGTH} s.`;
            }
            if (next && end > next.start && next.end - end < MIN_TRACK_LENGTH - 1e-6) {
                return `That would leave track ${next.number} shorter than ${MIN_TRACK_LENGTH} s.`;
            }
            if (previous && start < previous.end && start - previous.start < MIN_TRACK_LENGTH - 1e-6) {
                return `That would leave track ${previous.number} shorter than ${MIN_TRACK_LENGTH} s.`;
            }
            return '';
        },

        /**
         * Typed Start/End (inline Adjust): apply, or refuse with a warning.  The field always ends up
         * showing the stored value, so text that was not applied (or was capped) never stays on screen.
         */
        applyTypedBounds(idx, which, value, input) {
            const track = this.detectedTracks[idx];
            if (!track) return false;
            if (this.currentFileExporting) {   // the fields are disabled too, but a stale event must not edit a locked recording
                if (input) input.value = track[which];
                return false;
            }
            const typed = parseFloat(value);
            let changed = false;
            if (!isNaN(typed) && typed >= 0) {
                const start = which === 'start' ? typed : track.start;
                const end = Math.min(which === 'end' ? typed : track.end, this.recordingEnd());
                const problem = this.typedBoundsProblem(idx, start, end, which);
                if (problem) {
                    this.notify(problem, { type: 'warning', timeout: 5000 });
                } else {
                    changed = this.applyTrackBounds(idx, start, end);
                    this.syncRegionsAround(idx);
                }
            }
            if (input) input.value = track[which];
            return changed;
        },

        /** Update track start time (inline Adjust) */
        updateTrackStart(idx, value, input = null) {
            return this.applyTypedBounds(idx, 'start', value, input);
        },

        /** Update track end time (inline Adjust) */
        updateTrackEnd(idx, value, input = null) {
            return this.applyTypedBounds(idx, 'end', value, input);
        },

        /** "3:45", "3:45.5", "1:02:03" or plain seconds -> seconds; null if unreadable. */
        parseLengthInput(text) {
            const trimmed = String(text ?? '').trim();
            if (/^\d+(\.\d+)?$/.test(trimmed)) return parseFloat(trimmed);
            const match = trimmed.match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
            if (!match) return null;
            const [, hours, minutes, seconds] = match;
            // With hours, minutes and seconds must be below 60; "3:75" is not a length
            if (parseFloat(seconds) >= 60 || (hours && parseInt(minutes, 10) >= 60)) return null;
            return (hours ? parseInt(hours, 10) * 3600 : 0) + parseInt(minutes, 10) * 60 + parseFloat(seconds);
        },

        /**
         * Typed length (e.g. from a streaming service): keep the start, end = start + length.
         * A next track that began exactly at the old end follows the cut (applyTrackBounds), so
         * nothing falls between them; overlaps are limited exactly like dragging.  A plain
         * "3.45" is refused: it is read as 3.45 s but is usually meant as 3:45.
         */
        setTrackLength(idx, text, input = null) {
            const track = this.detectedTracks[idx];
            if (!track) return false;
            if (this.currentFileExporting) {
                if (input) input.value = this.formatDuration(track.duration);
                return false;
            }
            const showLength = () => { if (input) input.value = this.formatDuration(track.duration); };
            const typedText = String(text ?? '').trim();
            if (MINUTES_DOT_SECONDS_PATTERN.test(typedText)) {
                const [minutes, seconds] = typedText.split('.');
                showLength();
                if (seconds.length === 2 && Number(seconds) < SECONDS_PER_MINUTE) {
                    const suggestion = `${parseInt(minutes, 10)}:${seconds}`;
                    // The toast outlives the click: by then rows may have been deleted or the recording
                    // switched or locked, so the action finds its track again and re-checks the file
                    const fileId = this.currentFileId;
                    const durationAtToast = track.duration;
                    this.notify(`Type ${suggestion} for minutes and seconds.`, {
                        type: 'warning',
                        timeout: 8000,
                        action: {
                            label: `Use ${suggestion}`,
                            fn: () => {
                                if (this.currentFileId !== fileId || this.currentFileExporting) return;
                                if (Math.abs(track.duration - durationAtToast) > 1e-6) return;   // retyped since
                                const currentIdx = this.detectedTracks.indexOf(track);
                                if (currentIdx >= 0) this.setTrackLength(currentIdx, suggestion, null);
                            },
                        },
                    });
                } else {
                    // "3.75" cannot be m:ss either, and "3.5" is ambiguous: refuse without offering a fix
                    this.notify('Type a length like 3:45 (minutes:seconds).', { type: 'warning', timeout: 4000 });
                }
                return false;
            }
            const length = this.parseLengthInput(text);
            if (!(length >= MIN_TRACK_LENGTH)) {
                showLength();
                this.notify('Type a length like 3:45 (minutes:seconds).', { type: 'warning', timeout: 4000 });
                return false;
            }
            const newEnd = Math.min(track.start + length, this.recordingEnd());   // never past the recording
            const problem = this.typedBoundsProblem(idx, track.start, newEnd);
            if (problem) {
                showLength();
                this.notify(problem, { type: 'warning', timeout: 5000 });
                return false;
            }
            const changed = this.applyTrackBounds(idx, track.start, newEnd);
            if (changed) this.syncRegionsAround(idx);
            showLength();
            if (newEnd - track.start < length - 0.05) {
                this.notify(`Track ${track.number} can only be ${this.formatDuration(track.duration)} here (the end of the recording is in the way).`, { type: 'info', timeout: 5000 });
            }
            return changed;
        },

        /**
         * Move track idx to [start, end].  Cuts that touch (guided detection makes them contiguous)
         * move together: a next track that started at the old end follows the new end, a previous
         * track that ended at the old start follows the new start, so no stretch of audio is left
         * in no file; when a neighbour followed a shrinking edge, an info toast offers to leave a gap
         * instead (offerGapAfterFollow).  A real gap stays a gap (a leftward end move makes it bigger); neighbours are
         * otherwise only pushed when the regions would overlap.  Every track keeps at least
         * MIN_TRACK_LENGTH (a neighbour that is already shorter stops the edit at its cut), a
         * whole-region move keeps its length and shifts at the recording's end or a neighbour.
         * Returns true when anything changed (and then marks the boundaries hand-edited).
         */
        applyTrackBounds(idx, start, end) {
            const tracks = this.detectedTracks;
            const track = tracks[idx];
            if (!track || !Number.isFinite(start) || !Number.isFinite(end)) return false;
            const prev = tracks[idx - 1];
            const next = tracks[idx + 1];
            const EPS = 1e-6;
            const MIN = MIN_TRACK_LENGTH;

            const startMoved = Math.abs(start - track.start) > EPS;
            const endMoved = Math.abs(end - track.end) > EPS;
            if (!startMoved && !endMoved) return false;

            // Neighbours that share a cut with this track, judged before anything moves
            const nextFollows = !!next && Math.abs(next.start - track.end) < TOUCHING_CUTS_S;
            const prevFollows = !!prev && Math.abs(prev.end - track.start) < TOUCHING_CUTS_S;

            const limit = this.recordingEnd();
            const endBound = next ? Math.max(next.start, next.end - MIN) : Infinity;
            const startBound = prev ? Math.min(prev.end, prev.start + MIN) : 0;
            const requestedStart = start;
            const requestedEnd = end;
            if (startMoved && endMoved) {
                // Whole-region drag: keep the length, stop at the recording's end and the neighbours
                const length = end - start;
                if (end > limit) { start -= end - limit; end = limit; }
                if (end > endBound) { end = endBound; start = end - length; }
                if (start < startBound) { start = startBound; end = start + length; }
                if (start < 0) { end -= start; start = 0; }
            } else if (endMoved) {
                const lastEnd = Math.min(limit, endBound);
                end = Math.min(end, lastEnd);
                end = Math.max(end, start + MIN);
                // The MIN floor must fit before the recording's end and the next cut, and a track that
                // was already too short must not move against the drag to reach it
                if (end > lastEnd + EPS || (requestedEnd < track.end) !== (end < track.end) && end !== track.end) return false;
            } else {
                start = Math.max(start, startBound, 0);
                start = Math.min(start, end - MIN);
                if (start < Math.max(startBound, 0) - EPS || (requestedStart > track.start) !== (start > track.start) && start !== track.start) return false;
            }

            const valid = end - start >= MIN - EPS &&
                (!next || end <= next.start || next.end - end >= MIN - EPS) &&
                (!prev || start >= prev.end || start - prev.start >= MIN - EPS);
            if (!valid) return false;

            const endChanged = Math.abs(end - track.end) > EPS;
            const startChanged = Math.abs(start - track.start) > EPS;
            if (!endChanged && !startChanged) return false;

            // A neighbour that followed a shrinking edge (rather than being pushed by an overlap) could
            // have been meant as a gap: offered afterwards.  Edges move one at a time or a whole region
            // shifts one way, so at most one neighbour follows.
            let followed = null;
            if (next && nextFollows && end < next.start - EPS) {
                followed = { neighbour: next, edge: 'start', before: next.start };
            }
            if (prev && prevFollows && start > prev.end + EPS) {
                followed = { neighbour: prev, edge: 'end', before: prev.end };
            }

            track.start = start;
            track.end = end;
            track.duration = end - start;
            if (next && ((nextFollows && endChanged) || end > next.start)) {
                next.start = end;
                next.duration = next.end - next.start;
            }
            if (prev && ((prevFollows && startChanged) || start < prev.end)) {
                prev.end = start;
                prev.duration = prev.end - prev.start;
            }
            this.markEdited();
            this.offerGapAfterFollow(track, followed);
            return true;
        },

        /**
         * After a touching neighbour followed a cut (applyTrackBounds), an info toast offers
         * "Leave a gap", which puts the neighbour's cut back: the only way to separate tracks whose
         * cuts touch.  A newer offer replaces the older one (toasts with an action are never
         * evicted).  The toast outlives the edit, so the action does nothing once another recording
         * is open, this one is locked, the tracks were replaced, either cut moved since, or the
         * neighbour would drop under MIN_TRACK_LENGTH.
         */
        offerGapAfterFollow(track, followed) {
            if (this._gapToastId) this.dismissToast(this._gapToastId);
            this._gapToastId = null;
            if (!followed) return;
            const { neighbour, edge, before } = followed;
            const fileId = this.currentFileId;
            const trackStart = track.start;
            const trackEnd = track.end;
            const followedTo = neighbour[edge];
            const moved = (value, expected) => Math.abs(value - expected) > 1e-6;
            const verb = edge === 'start' ? 'starts' : 'ends';
            this._gapToastId = this.notify(
                `Track ${neighbour.number} now ${verb} at ${this.formatTime(followedTo)} too: touching cuts move together.`,
                {
                    type: 'info',
                    timeout: 8000,
                    action: {
                        label: 'Leave a gap',
                        fn: () => {
                            this._gapToastId = null;
                            if (this.currentFileId !== fileId || this.currentFileExporting) return;
                            if (!this.detectedTracks.includes(track) || !this.detectedTracks.includes(neighbour)) return;
                            if (moved(track.start, trackStart) || moved(track.end, trackEnd) || moved(neighbour[edge], followedTo)) return;
                            const restored = edge === 'start' ? neighbour.end - before : before - neighbour.start;
                            if (restored < MIN_TRACK_LENGTH - 1e-6) return;
                            neighbour[edge] = before;
                            neighbour.duration = neighbour.end - neighbour.start;
                            this.markEdited();
                            this.syncRegion(neighbour);
                        },
                    },
                },
            );
        },

        /** Push a track's values onto its waveform region */
        syncRegion(track) {
            if (!track || !this.waveformRegions) return;
            const region = this.waveformRegions.getRegions().find(r => r.id === `track-${track.number}`);
            if (region && (Math.abs(region.start - track.start) > 1e-6 || Math.abs(region.end - track.end) > 1e-6)) {
                region.setOptions({ start: track.start, end: track.end });
            }
        },

        syncRegionsAround(idx) {
            [idx - 1, idx, idx + 1].forEach(i => this.syncRegion(this.detectedTracks[i]));
        },

        /**
         * Initialize waveform visualization
         */
        async initWaveform() {
            if (!this.currentFileId || this.waveform) return;

            const fileId = this.currentFileId;
            this.waveformLoading = true;
            this.clearFallback();
            // The waveform this build created.  Every await below can outlive the build (file switch,
            // re-analysis, a newer build of the same file), and a stale one must touch nothing.
            let built = null;
            const isCurrentBuild = () => this.waveform === built && this.currentFileId === fileId;

            try {
                if (typeof WaveSurfer === 'undefined') {
                    throw new Error('WaveSurfer library not loaded. Please refresh the page.');
                }

                if (typeof WaveSurfer.Regions === 'undefined') {
                    throw new Error('WaveSurfer Regions plugin not loaded. Please refresh the page.');
                }

                if (this.waveform) {
                    this.waveform.destroy();
                }

                // After a failed build the container was hidden (the fallback player replaced it); WaveSurfer
                // measures it when it is created, so wait for it to be shown again
                const waveformContainer = typeof document !== 'undefined' ? document.getElementById('waveform') : null;
                if (waveformContainer && waveformContainer.offsetParent === null && this.$nextTick) {
                    await this.$nextTick();
                    if (this.currentFileId !== fileId || this.waveform) return;   // switched away, or a newer build
                }

                // Default MediaElement backend: renders instantly from the
                // precomputed peaks and streams audio on demand, instead of
                // WebAudio which downloads + decodes the whole file up front.
                //
                // height:'auto' fills the #waveform container, which MUST
                // have a fixed CSS height (see index.html) — a min-height
                // floor lets the canvas/container feedback loop grow the
                // waveform forever on fractional-DPI Windows displays (#63).
                this.waveform = markRaw(WaveSurfer.create({
                    container: '#waveform',
                    waveColor: '#93c5fd',
                    progressColor: '#1d4ed8',   // darker than waveColor: the played part is visible
                    cursorColor: '#1e40af',
                    height: 'auto',
                    normalize: false,   // peaks arrive pre-scaled (scalePeaksToRecording)
                    barWidth: 2,
                    barGap: 1,
                    hideScrollbar: true   // our own always-visible scrollbar sits under the waveform
                }));
                built = this.waveform;

                // With MediaElement + provided peaks, load() resolves without
                // fetching the audio — a later fetch failure only surfaces as
                // an 'error' event, which must clear the loading spinner.
                const waveform = this.waveform;
                let uiBound = false;
                // WaveSurfer re-emits EVERY media error here as emit('error', undefined) (network and
                // aborted ones too) and so does a throw inside its load/ready path: only the media
                // element's own code (still set at this point) says the WAV cannot be played.
                this.waveform.on('error', (err) => {
                    console.error('Waveform error:', err);
                    if (waveform !== this.waveform) return;
                    const code = waveform.getMediaElement?.()?.error?.code;
                    // A fallback in flight absorbs the twin of its own failure, whatever the code now says
                    if ((code === 3 || code === 4 || this.fallbackInFlight(waveform)) && this.fallBackToPreview(waveform, fileId)) return;
                    this.waveformLoading = false;
                    const message = (err && err.message) || err || MEDIA_ERROR_MESSAGES[code] || 'unknown';
                    // On the preview already: the server may be why (source gone, preview not ready)
                    if (this._audioSource?.waveform === waveform && !this._audioSource.precise) this.explainPreviewFailure(waveform, fileId, message);
                    else this.playerNotice = 'Audio playback error: ' + message;
                });

                // Transport state follows the player's own events
                this.waveform.on('play', () => { this.isPlaying = true; });
                this.waveform.on('pause', () => { this.isPlaying = false; this.cancelAudition(); });
                this.waveform.on('finish', () => { this.isPlaying = false; this.cancelAudition(); });
                this.waveform.on('timeupdate', (time) => this.onPlayerTime(time));
                // Keep the click density strip in step with zoom / resize / first render
                for (const ev of ['zoom', 'redraw', 'ready']) {
                    this.waveform.on(ev, () => this.refreshClickStrip());
                }
                // A click or drag on the waveform itself seeks (and abandons any audition)
                this.waveform.on('interaction', (time) => {
                    this.cancelAudition();
                    this.seekTo(time);
                });
                // The media element resets a currentTime set before it knows its length
                // (WaveSurfer renders from the peaks, so it may not have loaded the audio yet)
                const media = this.waveform.getMediaElement?.();
                if (media) {
                    media.volume = this.playerVolume;
                    media.preload = 'metadata';   // stream on demand; 'auto' would buffer the whole recording on every rebuild
                    const mediaListeners = {
                        // DECODE (3) / SRC_NOT_SUPPORTED (4) on the original WAV: retry once with the MP3 preview
                        error: () => {
                            this.playerBuffering = false;   // a failed load never finishes buffering
                            const code = media.error?.code;
                            if (code === 3 || code === 4) this.fallBackToPreview(waveform, fileId);
                        },
                        loadedmetadata: () => this.applyPendingSeek(),
                        seeking: () => { this.playerBuffering = true; },
                        waiting: () => { this.playerBuffering = true; },
                        seeked: () => { this.playerBuffering = false; },
                        playing: () => { this.playerBuffering = false; },
                        pause: () => { this.playerBuffering = false; },
                        ended: () => { this.playerBuffering = false; }
                    };
                    for (const [eventName, listener] of Object.entries(mediaListeners)) media.addEventListener(eventName, listener);
                    this.waveform.on('destroy', () => {
                        for (const [eventName, listener] of Object.entries(mediaListeners)) media.removeEventListener(eventName, listener);
                    });
                }

                this.waveformRegions = markRaw(this.waveform.registerPlugin(WaveSurfer.Regions.create()));
                this.tameRegionDragScroll(this.waveform, this.waveformRegions);
                this.guardRegionDragRelease(this.waveformRegions);
                this.bindWaveScrollbar(this.waveform);

                const peaksResponse = await fetch(`/api/waveform-peaks/${fileId}`);
                if (!isCurrentBuild()) return;
                if (!peaksResponse.ok) {
                    // e.g. 409/410: an imported file changed or vanished; say which and what to do
                    const data = await peaksResponse.json().catch(() => ({}));
                    const failure = new Error(data.detail || 'Failed to load waveform peaks');
                    failure.status = peaksResponse.status;
                    throw failure;
                }
                const peaksData = await peaksResponse.json();
                if (!isCurrentBuild()) return;

                this.waveform.on('ready', () => {
                    console.log('Waveform ready');

                    // 'ready' fires again after a preview-fallback reload: bind DOM listeners only once.
                    const firstReady = !uiBound;
                    uiBound = true;
                    const duration = this.waveform.getDuration();
                    this.playDuration = duration;
                    if (this.playTime > 0) this.seekTo(this.playTime);
                    const container = document.getElementById('waveform');
                    // offsetWidth can still be 0 when 'ready' fires (layout not settled; the scroller inside is
                    // 0 wide too). Then the zoom is 0, which WaveSurfer reads as "fill the parent" (= fit),
                    // and the zoom buttons work from the live fit (effectiveZoom) once the view has a width.
                    const containerWidth = container ? container.offsetWidth : 1000;

                    const calculatedZoom = fitToWidthZoom(containerWidth, duration);
                    this.currentZoom = this._restoreZoom || Math.min(calculatedZoom, MAX_INITIAL_ZOOM_PX_PER_SEC);
                    this._restoreZoom = null;
                    this.waveform.zoom(this.currentZoom);

                    const openWaveformContextMenu = (e) => {
                        const isSecondaryClick = e.type === 'contextmenu' || e.button === 2 || (e.button === 0 && e.ctrlKey);
                        if (!isSecondaryClick) {
                            return;
                        }

                        e.preventDefault();

                        const wrapper = this.waveform.getWrapper();
                        const rect = wrapper.getBoundingClientRect();
                        const relativeX = Math.max(0, Math.min((e.clientX - rect.left) / rect.width, 1));
                        const time = relativeX * this.waveform.getDuration();

                        this.contextMenu.x = e.clientX;
                        this.contextMenu.y = e.clientY;
                        this.contextMenu.time = time;
                        this.contextMenu.show = true;
                    };

                    // Add right-click handler for manual splits
                    if (firstReady) {
                        container.addEventListener('contextmenu', openWaveformContextMenu);
                        container.addEventListener('mousedown', openWaveformContextMenu);
                    }

                    setTimeout(() => {
                        // A re-detect or Undo within these 100 ms replaced this waveform
                        if (!isCurrentBuild()) return;
                        this.addTrackRegions();
                        this.waveformLoading = false;
                    }, 100);
                });

                // Regions cover the waveform and swallow its clicks: seek from here (plain primary click only)
                this.waveformRegions.on('region-clicked', (region, event) => this.onRegionClicked(region, event));

                this.waveformRegions.on('region-updated', (region) => {
                    this.updateTrackFromRegion(region);
                });

                // Add right-click handler for region actions
                this.waveformRegions.on('region-created', (region) => {
                    const regionElement = region.element;
                    if (regionElement) {
                        const openRegionContextMenu = (e) => {
                            const isSecondaryClick = e.type === 'contextmenu' || e.button === 2 || (e.button === 0 && e.ctrlKey);
                            if (!isSecondaryClick) {
                                return;
                            }

                            if (e.target.classList.contains('wavesurfer-handle')) {
                                return;
                            }

                            e.preventDefault();
                            e.stopPropagation();

                            const trackNumber = parseInt(region.id.replace('track-', ''), 10);
                            if (!isNaN(trackNumber)) {
                                const track = this.detectedTracks.find(t => t.number === trackNumber);
                                const wrapper = this.waveform.getWrapper();
                                const rect = wrapper.getBoundingClientRect();
                                const relativeX = Math.max(0, Math.min((e.clientX - rect.left) / rect.width, 1));
                                const time = relativeX * this.waveform.getDuration();

                                this.regionContextMenu.x = e.clientX;
                                this.regionContextMenu.y = e.clientY;
                                this.regionContextMenu.trackNumber = trackNumber;
                                this.regionContextMenu.isIgnored = track ? track.ignored : false;
                                this.regionContextMenu.time = time;
                                this.regionContextMenu.show = true;
                            }
                        };

                        regionElement.addEventListener('contextmenu', openRegionContextMenu);
                        regionElement.addEventListener('mousedown', openRegionContextMenu);
                    }
                });

                // Pass duration only when valid — WaveSurfer can then render
                // immediately from pre-computed peaks without fetching the audio.
                // If duration is missing or 0 (probe failed at upload), omit it
                // so WaveSurfer falls back to fetching the file (slower but safe).
                const knownDuration = peaksData.duration > 0 ? peaksData.duration : undefined;
                // Browsers that cannot play WAV at all go straight to the MP3 preview.
                const preciseOk = !!(media && media.canPlayType && media.canPlayType('audio/wav'));
                const peaks = [scalePeaksToRecording(peaksData.peaks)];
                // Raw: Alpine must not wrap the ~240k-element peaks in a proxy for WaveSurfer
                this._audioSource = markRaw({ waveform, fileId, precise: preciseOk, peaks,
                    duration: knownDuration, fellBack: false, settled: true, generation: 0 });
                this.playerInfo = preciseOk ? '' : PREVIEW_AUDIO_NOTICE;
                await this.waveform.load(this.audioUrl(fileId, preciseOk), peaks, knownDuration);

            } catch (error) {
                // A fallback reload already took over this load's failure.
                if (this._audioSource?.fellBack) return;
                console.error('Waveform initialization failed:', error);
                // A failure of a build that was replaced (another file, a newer waveform) concerns
                // nothing on screen: no toast, no teardown, no fallback
                if (!isCurrentBuild()) return;
                this.notifyError('Failed to load the waveform', error);
                // A half-built waveform (created before the peaks request) would still answer Play and
                // zoom, and could play beside the fallback: tear it down first.  destroyWaveform also
                // clears fallbackAudioUrl and resets loading, so the fallback is set after it.
                this.destroyWaveform();
                this.waveformLoading = false;
                // The source itself is gone or changed (410/409 from _require_source): /api/audio
                // refuses it too, so a fallback player could never play; the toast says why
                if (SOURCE_REFUSED_STATUSES.has(error?.status)) return;
                // So the recording can still be heard: the MP3 preview URL, not the precise WAV the
                // waveform plays (the WAV may be what failed; this URL never serves the source)
                this.fallbackAudioUrl = `/api/audio/${fileId}`;
                this.$nextTick?.(() => this.applyPlayerVolume());
            }
        },

        /** True while a preview-fallback reload of this waveform is still loading */
        fallbackInFlight(waveform) {
            const source = this._audioSource;
            return !!source && source.waveform === waveform && source.fellBack && !source.settled;
        },

        /** The waveform's audio URL: the original WAV (`precise`) or the preview served by default */
        audioUrl(fileId, precise) {
            return precise ? `/api/audio/${fileId}?precise=true` : `/api/audio/${fileId}`;
        },

        /**
         * The original WAV failed to play: reload the MP3 preview once, keeping peaks, zoom,
         * playhead and paused/playing state. Returns true when it took over the error.
         * Never loops: an error on the preview URL falls through to the normal notice.
         */
        fallBackToPreview(waveform, fileId) {
            const source = this._audioSource;
            if (!source || source.waveform !== waveform || waveform !== this.waveform || fileId !== this.currentFileId) return false;
            // The media element and WaveSurfer both report the same failure: absorb the twin while reloading.
            if (source.fellBack && !source.settled) return true;
            if (!source.precise) return false;
            this.reloadPreview(waveform, fileId, source);
            return true;
        },

        /**
         * Load the MP3 preview into the waveform, keeping peaks, zoom, playhead and paused/playing
         * state. Shared by the fallback from the WAV and the single retry once the server has the preview.
         */
        reloadPreview(waveform, fileId, source) {
            source.precise = false;
            source.fellBack = true;
            source.settled = false;
            source.generation++;   // a play() started on the earlier source is now stale
            const resume = this.isPlaying;
            this.isPlaying = false;
            this.playerInfo = PREVIEW_AUDIO_NOTICE;
            this.waveformLoading = true;
            this._restoreZoom = this.effectiveZoom();
            if (this.playTime > 0) this._pendingSeek = this.playTime;
            const stale = () => waveform !== this.waveform || fileId !== this.currentFileId;
            Promise.resolve(waveform.load(this.audioUrl(fileId, false), source.peaks, source.duration)).then(() => {
                source.settled = true;
                if (stale()) return;
                this.playerNotice = '';   // a retry after a failure: the preview plays now
                if (resume) this.startPlayback();
            }, (err) => {
                source.settled = true;
                if (stale()) return;
                console.error('Preview fallback failed:', err);
                this.waveformLoading = false;
                this.explainPreviewFailure(waveform, fileId, (err && err.message) || err || 'unknown');
            });
        },

        /**
         * The preview could not be played either. Show the player's own message at once, then ask the
         * server why with a ranged GET of the non-waiting probe form of the preview URL (`wait=0`, which
         * never waits; it starts the encode only if none ran yet, and never re-runs a failed one):
         *  - not ok: its `detail` replaces the message (410 source gone, 409 changed, 503 preview not
         *    ready or not made). A 503 with Retry-After means "still being prepared": poll every
         *    `previewPollIntervalMs`, up to `previewPollMaxMs`;
         *  - ok: the preview is there now (the encode finished meanwhile): reload it, once per waveform,
         *    so this never loops;
         *  - the probe itself failing keeps the player's message.
         * Stops silently when the file is switched, the waveform rebuilt or destroyed.
         */
        async explainPreviewFailure(waveform, fileId, fallbackMessage) {
            const source = this._audioSource;
            const stale = () => waveform !== this.waveform || fileId !== this.currentFileId || this._audioSource !== source;
            if (!source || stale() || source.probing) return;
            const show = (message) => { if (!stale()) this.playerNotice = 'Audio playback error: ' + message; };
            show(fallbackMessage);
            source.probing = true;   // the error and its WaveSurfer twin must start one probe loop, not two
            try {
                const deadline = Date.now() + this.previewPollMaxMs;
                for (;;) {
                    let response;
                    try {
                        response = await fetch(this.audioUrl(fileId, false) + '?wait=0', { headers: { Range: 'bytes=0-1' } });
                    } catch (err) {
                        return;
                    }
                    if (stale()) return;
                    if (response.ok) {
                        if (source.settled && !source.previewRetried) {
                            source.previewRetried = true;
                            this.reloadPreview(waveform, fileId, source);
                        }
                        return;
                    }
                    const data = await response.json().catch(() => ({}));
                    if (stale()) return;
                    show(data.detail || `the server answered HTTP ${response.status}`);
                    const stillPreparing = response.status === 503 && response.headers?.get?.('Retry-After');
                    if (!stillPreparing || Date.now() >= deadline) return;
                    await new Promise(resolve => setTimeout(resolve, this.previewPollIntervalMs));
                    if (stale()) return;
                }
            } finally {
                source.probing = false;
            }
        },

        /**
         * Add draggable region markers for each track
         */
        addTrackRegions() {
            if (!this.waveformRegions || !this.waveform) return;

            const totalDuration = this.waveform.getDuration();

            try {
                this.waveformRegions.clearRegions();
            } catch (e) {
                console.error('Error clearing regions:', e);
            }

            this.detectedTracks.forEach((track, idx) => {
                try {
                    const clampedStart = Math.min(track.start, totalDuration);
                    const clampedEnd = Math.min(track.end, totalDuration);

                    if (clampedEnd <= clampedStart) return;

                    this.waveformRegions.addRegion({
                        start: clampedStart,
                        end: clampedEnd,
                        color: this.getTrackColor(idx, track.ignored),
                        drag: true,
                        resize: true,
                        id: `track-${track.number}`,
                        content: `Track ${track.number}`
                    });
                } catch (e) {
                    console.error(`Failed to create region for Track ${track.number}:`, e);
                }
            });

            this.addExpectedMarkers(totalDuration);

            // Regions were rebuilt: re-apply the current-track emphasis
            this.playheadIdx = -1;
            if (this.playTime > 0) this.updateCurrentTrack(this.playTime, true);
        },

        /**
         * Thin dashed, non-interactive markers at the Discogs-expected breaks.  Their ids
         * start with "expected-", so nothing treats them as tracks.  A dashed line (not
         * colour alone) tells them from the cuts.
         */
        addExpectedMarkers(totalDuration) {
            if (!this.waveformRegions) return;
            const total = totalDuration || this.waveform?.getDuration?.() || Infinity;
            this.expectedBoundaries.forEach((time, i) => {
                if (!(time > 0 && time < total)) return;
                try {
                    const marker = this.waveformRegions.addRegion({
                        start: time,
                        color: EXPECTED_MARKER_COLOR,
                        drag: false,
                        resize: false,
                        id: `expected-${i + 1}`
                    });
                    if (marker && marker.element && marker.element.style) {
                        marker.element.style.pointerEvents = 'none';
                        marker.element.style.borderLeft = `2px dashed ${EXPECTED_MARKER_COLOR}`;
                        marker.element.style.backgroundColor = 'transparent';
                    }
                } catch (e) {
                    console.error('Failed to create expected-boundary marker:', e);
                }
            });
        },

        /** Drop the ghost markers (data and drawn regions) */
        clearExpectedMarkers() {
            this.expectedBoundaries = [];
            if (!this.waveformRegions) return;
            try {
                this.waveformRegions.getRegions()
                    .filter(region => String(region.id).startsWith('expected-'))
                    .forEach(region => region.remove());
            } catch (e) {
                console.error('Error clearing expected markers:', e);
            }
        },

        /** Why a right-click split found no track to cut: a gap or the outside, or exactly a boundary */
        notifySplitRefused(time) {
            const touchesTrack = this.detectedTracks.some(t => time >= t.start && time <= t.end);
            this.notify(touchesTrack
                ? 'Cannot split here: the position must be inside a track, not on a boundary.'
                : 'This spot is between tracks; right-click inside a track to split it.',
                { type: 'warning', timeout: 6000 });
        },

        /**
         * Split track at context menu position
         */
        splitAtContextMenu() {
            this.contextMenu.show = false;

            const time = this.contextMenu.time;

            // Find which track contains this time position (must be strictly inside)
            const trackIndex = this.detectedTracks.findIndex(t =>
                time > t.start && time < t.end
            );

            if (trackIndex === -1) {
                this.notifySplitRefused(time);
                return;
            }

            const trackToSplit = this.detectedTracks[trackIndex];

            // Create two new tracks from the split
            const newTrack1 = {
                number: trackToSplit.number,
                start: trackToSplit.start,
                end: time,
                duration: time - trackToSplit.start,
                editing: false,
                ignored: false
            };

            const newTrack2 = {
                number: trackToSplit.number + 1,
                start: time,
                end: trackToSplit.end,
                duration: trackToSplit.end - time,
                editing: false,
                ignored: false
            };

            // Replace the split track with two new tracks, then renumber cleanly
            this.detectedTracks.splice(trackIndex, 1, newTrack1, newTrack2);
            this.renumberTracks();
            this.markEdited();

            // Refresh waveform regions
            this.addTrackRegions();

            // Clear any selected release (track count changed)
            this.dropReleaseAfterEdit();
        },

        /**
         * Delete track from region context menu
         */
        deleteTrackFromRegionMenu() {
            this.regionContextMenu.show = false;
            this.deleteTrack(this.regionContextMenu.trackNumber);
        },

        /**
         * Split track at region context menu position
         */
        splitAtRegionContextMenu() {
            this.regionContextMenu.show = false;

            const time = this.regionContextMenu.time;

            // Find which track contains this time position (must be strictly inside)
            const trackIndex = this.detectedTracks.findIndex(t =>
                time > t.start && time < t.end
            );

            if (trackIndex === -1) {
                this.notifySplitRefused(time);
                return;
            }

            const trackToSplit = this.detectedTracks[trackIndex];

            // Create two new tracks from the split
            const newTrack1 = {
                number: trackToSplit.number,
                start: trackToSplit.start,
                end: time,
                duration: time - trackToSplit.start,
                editing: false,
                ignored: false
            };

            const newTrack2 = {
                number: trackToSplit.number + 1,
                start: time,
                end: trackToSplit.end,
                duration: trackToSplit.end - time,
                editing: false,
                ignored: false
            };

            // Replace the split track with two new tracks, then renumber cleanly
            this.detectedTracks.splice(trackIndex, 1, newTrack1, newTrack2);
            this.renumberTracks();
            this.markEdited();

            // Refresh waveform regions
            this.addTrackRegions();

            // Clear any selected release (track count changed)
            this.dropReleaseAfterEdit();
        },

        /**
         * Delete a track and renumber the rest.  Immediate; an Undo toast
         * restores the tracks (and the release selection the delete clears)
         * and redraws the regions.
         */
        deleteTrack(trackNumber) {
            const trackIndex = this.detectedTracks.findIndex(t => t.number === trackNumber);

            if (trackIndex === -1) {
                return;
            }

            const fileId = this.currentFileId;
            const snapshot = this.snapshotEdits();

            // Remove the track, then renumber cleanly
            this.detectedTracks.splice(trackIndex, 1);
            this.renumberTracks();
            this.markEdited();

            // Refresh waveform regions
            this.addTrackRegions();

            // Clear any selected release (track count changed)
            this.dropReleaseAfterEdit();

            this.notifyUndo(`Deleted track ${trackNumber}.`, () => this.restoreEdits(snapshot), { fileId });
        },

        /**
         * Splitting or deleting a track changes the track count, so the selected release is
         * dropped, with everything that belonged to it: its sides, mapping and the ghost
         * markers of its lengths.  (Undo of a delete restores them from its snapshot.)
         */
        dropReleaseAfterEdit() {
            this.trackForm = null;   // the rows (and the release) the form was about to edit are gone
            if (!this.selectedRelease) return;
            this.selectedRelease = null;
            this.resetDonors();   // a donor list belongs to the release that was just dropped
            this.selectedSides = [];
            this.suggestedSides = [];
            this.sidesSuggestionReason = '';
            this.sidesTouched = false;
            this.trackCountMismatch = false;
            this.trackMappingReversed = false;
            this.customMapping = [];
            this.clearExpectedMarkers();
        },

        renumberTracks() {
            this.detectedTracks.forEach((track, i) => { track.number = i + 1; });
        },

        /**
         * Get count of non-ignored tracks
         */
        get activeTrackCount() {
            return this.detectedTracks.filter(t => !t.ignored).length;
        },

        /**
         * Toggle track ignored status and update region color
         */
        toggleTrackIgnored(track) {
            if (this.analyzing) return;   // a running detection would discard it or mistake it for a boundary edit
            track.ignored = !track.ignored;
            this.trackForm = null;   // its "also used by" list counts only rows that are not ignored

            // The track under the playhead keeps its emphasis (or loses it when ignored) right away
            // instead of waiting for the playhead to change track
            const idx = this.detectedTracks.findIndex(t => t.number === track.number);
            this.setRegionEmphasis(idx, idx === this.playheadIdx);
        },

        /**
         * Get region color for track by index (grey when ignored).
         * Red is deliberately not in the palette so it never reads as ignored.
         */
        getTrackColor(idx, ignored = false) {
            if (ignored) return 'rgba(107, 114, 128, 0.3)';
            const colors = [
                'rgba(59, 130, 246, 0.3)',
                'rgba(16, 185, 129, 0.3)',
                'rgba(245, 158, 11, 0.3)',
                'rgba(139, 92, 246, 0.3)',
                'rgba(236, 72, 153, 0.3)',
                'rgba(6, 182, 212, 0.3)',
            ];
            return colors[idx % colors.length];
        },

        /**
         * Update track data when region is dragged/resized
         */
        updateTrackFromRegion(region) {
            // Ghost markers (and anything else) are not tracks
            if (!region || typeof region.id !== 'string' || !region.id.startsWith('track-')) return;

            const trackNumber = parseInt(region.id.slice('track-'.length), 10);
            const idx = this.detectedTracks.findIndex(t => t.number === trackNumber);
            if (idx < 0) return;

            // setOptions() (colour, a neighbour pushed along) fires this event too: only a
            // real move of the cut is a hand edit, and applyTrackBounds marks only that.
            const startBefore = this.detectedTracks[idx].start;
            const endBefore = this.detectedTracks[idx].end;
            const requestedStart = region.start;
            const requestedEnd = region.end;
            this.applyTrackBounds(idx, requestedStart, requestedEnd);
            // region-updated fires once per drag end and the region holds what the user asked for;
            // when the track ended up elsewhere the region is about to snap back or shrink: say why
            const track = this.detectedTracks[idx];
            if (Math.abs(track.start - requestedStart) > REGION_CLAMP_TOLERANCE_S
                || Math.abs(track.end - requestedEnd) > REGION_CLAMP_TOLERANCE_S) {
                const moved = (track.start !== startBefore || track.end !== endBefore);
                const pastRecording = requestedEnd > this.recordingEnd() + REGION_CLAMP_TOLERANCE_S;
                this.notify(pastRecording
                    ? (moved ? `Track ${track.number} stops at the end of the recording.` : `Track ${track.number} can't move past the end of the recording.`)
                    : moved
                        ? `Track ${track.number} stops here: every track keeps at least ${MIN_TRACK_LENGTH} s.`
                        : `Track ${track.number} can't move there: every track keeps at least ${MIN_TRACK_LENGTH} s.`,
                    { type: 'info', timeout: 4000 });
            }
            // Push any clamping / neighbour changes back onto the regions
            this.syncRegionsAround(idx);
        },

        /** Clock text m:ss for the transport readout */
        formatClock(seconds) {
            const whole = Math.max(0, Math.floor(Number(seconds) || 0));
            return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
        },

        /** Start playback, reporting a failure inline instead of silently */
        startPlayback() {
            const waveform = this.waveform;
            if (!waveform) return;
            // A play() started on the WAV can reject after the preview fallback took over (and
            // restarted playback itself); that says nothing about the preview.
            const generation = this._audioSource?.generation;
            this.followPlayhead(true);
            try {
                const started = waveform.play();
                if (started && typeof started.then === 'function') {
                    started.then(() => { if (this.waveform === waveform) this.playerNotice = ''; }, (err) => {
                        // A reply for a waveform that was destroyed or replaced meanwhile (file switch,
                        // re-analysis, Snap) says nothing about the current one
                        if (this.waveform !== waveform || this._audioSource?.generation !== generation) return;
                        // Pause (or a teardown) before playback started: the user's own action, not a failure
                        if (err && err.name === 'AbortError') return;
                        console.error('Playback failed:', err);
                        this.isPlaying = false;
                        // A load failure can leave the media element "playing"; stop it so the
                        // next click plays instead of pausing
                        waveform.pause();
                        this.playerNotice = 'Could not start playback: ' + ((err && err.message) || err || 'unknown error');
                    });
                } else {
                    this.playerNotice = '';
                }
            } catch (err) {
                console.error('Playback failed:', err);
                this.playerNotice = 'Could not start playback: ' + ((err && err.message) || err);
            }
        },

        /** Remove the fallback player: stop it first (dropping the src would not stop a playing element) */
        clearFallback() {
            this.$refs?.fallbackAudio?.pause?.();
            this.fallbackAudioUrl = '';
        },

        /** A built waveform that has loaded its duration: header Play, zoom, Space and the row buttons need it */
        get playerReady() {
            return !!this.waveform && !this.waveformLoading && this.playDuration > 0;
        },

        /** Put the chosen volume on the waveform's media element and on the fallback player */
        applyPlayerVolume() {
            const media = this.waveform?.getMediaElement?.();
            if (media) media.volume = this.playerVolume;
            const fallbackElement = this.$refs?.fallbackAudio;
            if (fallbackElement) fallbackElement.volume = this.playerVolume;
        },

        /** Volume slider: 0-1, applied at once and remembered; anything else is ignored */
        setPlayerVolume(value) {
            const volume = Number(value);
            if (value === '' || value === null || !Number.isFinite(volume)) return;
            this.playerVolume = Math.min(1, Math.max(0, volume));
            this.applyPlayerVolume();
            try { localStorage.setItem(PLAYER_VOLUME_STORAGE_KEY, String(this.playerVolume)); } catch (error) { /* storage unavailable: the choice lasts for this session */ }
        },

        /** The fallback player's own volume control moved: keep the slider and storage in step */
        onFallbackVolumeChange(audioElement) {
            if (audioElement && audioElement.volume !== this.playerVolume) this.setPlayerVolume(audioElement.volume);
        },

        /** The one Play/Pause toggle, bound to the real player state */
        togglePlay() {
            if (!this.waveform) return;
            this.cancelAudition();
            if (this.isPlaying) {
                this.waveform.pause();
                return;
            }
            this.startPlayback();
        },

        pauseWaveform() {
            this.cancelAudition();
            if (this.waveform && typeof this.waveform.pause === 'function') this.waveform.pause();
        },

        seekTo(time) {
            if (!this.waveform || !Number.isFinite(time)) return;
            time = Math.max(0, Math.min(time, this.waveform.getDuration()));
            this.followPlayhead(true);   // a seek (click, row play, audition) brings the view back to the playhead
            const media = this.waveform.getMediaElement?.();
            this._pendingSeek = media?.readyState === 0 ? time : null;
            this.waveform.setTime(time);
            this.onPlayerTime(time);
        },

        /** Apply a seek that was made before the media element had its metadata */
        applyPendingSeek() {
            if (this._pendingSeek === null || !this.waveform) return;
            const time = this._pendingSeek;
            this._pendingSeek = null;
            this.waveform.setTime(time);
            this.onPlayerTime(time);
        },

        /**
         * Pointer-focus tracking for Space (see onGlobalKeydown).  A focusin that arrives between a
         * pointerdown and the following pointerup/task was caused by the mouse; any other focusin
         * (Tab, script) was not.  Clicking the element that already has focus fires no focusin, so
         * pointerdown marks it pointer-focused directly.
         */
        onPointerDown(e) {
            this._pointerFocus.pending = true;
            const active = document.activeElement;
            if (active && active !== document.body && active.contains(e.target)) this._pointerFocus.byPointer = true;

        },

        /** A cancelled pointer (touch scroll, pen) never reaches pointerup: it must not stay "pending" */
        onPointerCancel() {
            this._pointerFocus.pending = false;
        },

        onPointerUp() {
            // After the click's own focus change, which comes before pointerup's task ends
            setTimeout(() => {
                this._pointerFocus.pending = false;
                // A press that landed on something taking no focus (a scrollbar) leaves the focused element
                // and its claim alone; the claim ends only once focus has really moved off it
                if (document.activeElement !== this._pointerFocus.lastFocused) this._pointerFocus.lastFocused = null;
            }, 0);
        },

        onFocusIn(e) {
            // The listeners are bound once (bindGlobalListeners), so an event normally arrives once;
            // if it ever arrives twice, the second call must not undo the first.
            if (e && this._pointerFocus.lastFocusIn === e) return;
            this._pointerFocus.lastFocusIn = e || null;
            const focused = e && e.target ? e.target : null;
            // Browsers re-dispatch focusin on the focused element when the window regains focus: with no
            // pointer press pending that is no new focus, so the origin of the focus is unchanged
            const windowReactivation = focused !== null && focused === this._pointerFocus.lastFocused && !this._pointerFocus.pending;
            if (!windowReactivation) this._pointerFocus.byPointer = this._pointerFocus.pending;
            this._pointerFocus.lastFocused = focused;
            this._pointerFocus.pending = false;
        },

        /**
         * Space toggles playback, except while typing, in a dialog or a right-click menu, or on a
         * control that uses Space itself.  Text fields, textareas and sliders always keep it.  A button,
         * checkbox, radio button or select keeps it only when it was focused from the keyboard:
         * Chromium, Firefox and WebView2 also focus a control that was merely clicked (WKWebView does
         * not), and Space would then press it again (flip Reverse, un-ignore, delete the next track,
         * toggle a checkbox, open a select).  :focus-visible cannot tell them apart:
         * Chromium's heuristic turns it on at any keypress, so the focus origin is tracked from the
         * pointer events instead.  For a pointer-focused button Space plays/pauses, and preventDefault
         * on keydown stops the button's own activation (a button is clicked by the keyup of Space, and
         * only after an un-cancelled keydown); Firefox is also told to ignore the keyup (onGlobalKeyup).
         */
        onGlobalKeydown(e) {
            // Any key ends a pointer press's claim on the next focus: Tab's keydown precedes its focusin
            this._pointerFocus.pending = false;
            // Tabbing out of the document and back onto the same element is keyboard focus, not the
            // window re-activation that onFocusIn tells apart by "same element, nothing pending"
            // (plain or Shift+Tab only: Ctrl/Alt/Meta+Tab may reach a tabless WebView without moving focus)
            if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) this._pointerFocus.lastFocused = null;
            if (e.code !== 'Space' && e.key !== ' ') return;
            // An event the first handler already claimed is defaultPrevented: a second look at it must not
            // reset anything (the listeners are bound once, so this is only a safeguard)
            if (e.defaultPrevented) return;
            // A claimed Space whose keyup never came (window switch) must not cancel a later keyup
            this._spaceClaimedByPlayer = false;
            const target = e.target;
            const tag = target && target.tagName ? String(target.tagName).toUpperCase() : '';
            // A range input (the volume slider) has no use for Space, so it never owns it
            const isRangeInput = tag === 'INPUT' && String(target.type).toLowerCase() === 'range';
            if (target && target.isContentEditable) return;
            // A button, checkbox, radio button or select keeps Space only when keyboard-focused; a
            // pointer-focused button must never be pressed by it, whatever the modifiers and whether or
            // not the player can play right now.  A pointer-focused checkbox, radio button or select is
            // claimed the same way, except while Settings, setup or a right-click menu is open: the
            // player is out of reach there, so the control keeps its Space (a ticked box, not a dead key).
            // (With a modifier only the keyup is cancelled; a select that opens on keydown may still open.)
            // Text fields, number fields and textareas keep Space always.
            const inputType = tag === 'INPUT' ? String(target.type).toLowerCase() : '';
            const pointerReleasable = tag === 'BUTTON' || tag === 'SELECT' || SPACE_POINTER_RELEASABLE_INPUT_TYPES.has(inputType);
            if (SPACE_OWNING_TAGS.has(tag) && !isRangeInput && !pointerReleasable) return;
            if (pointerReleasable && !this._pointerFocus.byPointer) return;
            // Nothing to play or out of reach (Settings, setup, a right-click menu, no waveform yet, or the
            // plain fallback player): a clicked checkbox, radio button or select then keeps its own Space
            // rather than Space becoming a dead key.  A button is still never pressed by it.
            const playerOutOfReach = this.showSettings || this.setupRequired
                || this.contextMenu.show || this.regionContextMenu.show
                || !this.playerReady || !!this.fallbackAudioUrl;
            if (pointerReleasable && tag !== 'BUTTON' && playerOutOfReach) return;
            const modifierHeld = e.ctrlKey || e.metaKey || e.altKey;
            if (pointerReleasable) {
                // With a modifier only the keyup is cancelled: preventDefault on the keydown could swallow a
                // system shortcut (Alt+Space opens the Windows window menu), and cancelling the keyup alone
                // stops the button's activation (measured with real input in Chromium, WebKit and Firefox)
                if (modifierHeld) this._spaceClaimedByPlayer = true;
                else this._claimSpace(e);
            }
            if (modifierHeld) return;
            if (this.showSettings || this.setupRequired || !this.playerReady) return;
            if (this.contextMenu.show || this.regionContextMenu.show || this.fallbackAudioUrl) return;
            if (!pointerReleasable) this._claimSpace(e);
            // A held key repeats keydown: keep the page from scrolling, but toggle only once
            if (e.repeat) return;
            this.togglePlay();
        },

        /** Take this Space: no page scroll, no button press; its keyup is cancelled as well */
        _claimSpace(e) {
            e.preventDefault();
            this._spaceClaimedByPlayer = true;
        },

        /** Cancel the keyup of a Space the player took, so a mouse-focused button is never clicked by it */
        onGlobalKeyup(e) {
            if (!this._spaceClaimedByPlayer || (e.code !== 'Space' && e.key !== ' ')) return;
            this._spaceClaimedByPlayer = false;
            e.preventDefault();
        },

        /** The playhead moved */
        onPlayerTime(time) {
            this.playTime = time;
            if (this._auditionStop !== null && time >= this._auditionStop) {
                this._auditionStop = null;
                if (this.waveform) this.waveform.pause();
            }
            this.updateCurrentTrack(time);
        },

        /**
         * Track whose [start, end) contains the playhead (-1 in a gap).  Only touches the
         * regions when the index actually changes (timeupdate fires several times a second).
         */
        updateCurrentTrack(time, force = false) {
            let idx = -1;
            for (let i = 0; i < this.detectedTracks.length; i++) {
                const track = this.detectedTracks[i];
                if (time >= track.start && time < track.end) { idx = i; break; }
            }
            if (idx === this.playheadIdx && !force) return;
            const previousIdx = this.playheadIdx;
            this.playheadIdx = idx;
            this.setRegionEmphasis(previousIdx, false);
            this.setRegionEmphasis(idx, true);
        },

        /** Strengthen the region tint of the track under the playhead (an ignored track stays grey) */
        setRegionEmphasis(idx, on) {
            const track = this.detectedTracks[idx];
            if (!track || !this.waveformRegions) return;
            const region = this.waveformRegions.getRegions().find(r => r.id === `track-${track.number}`);
            if (!region) return;
            let color = this.getTrackColor(idx, track.ignored);
            if (on && !track.ignored) color = color.replace(/0\.3\)$/, '0.55)');
            region.setOptions({ color });
        },

        /** Row toggle: play this track in the waveform (continuing onward) or pause */
        toggleTrackPlay(idx) {
            const track = this.detectedTracks[idx];
            if (!track || !this.waveform) return;
            this.cancelAudition();
            if (this.isPlaying && this.playheadIdx === idx) {
                this.waveform.pause();
                return;
            }
            this.seekTo(track.start);
            this.startPlayback();
        },

        /** Hear a cut point: AUDITION_PADDING_S before to after the track's start or end */
        auditionCut(idx, which) {
            const track = this.detectedTracks[idx];
            if (!track || !this.waveform) return;
            const total = this.waveform.getDuration() || Infinity;
            const cut = which === 'end' ? track.end : track.start;
            this.cancelAudition();
            this.seekTo(Math.max(0, cut - AUDITION_PADDING_S));
            this._auditionStop = Math.min(total, cut + AUDITION_PADDING_S);
            this.startPlayback();
        },

        cancelAudition() {
            this._auditionStop = null;
        },

        /**
         * Region click: seek to the click position.  A drag never arrives here: the regions plugin
         * cancels the primary-button pointerdown on a region and swallows the click that ends a real
         * drag (capture-phase click listener), so every 'region-clicked' is a plain click.
         */
        onRegionClicked(region, e) {
            if (!this.waveform || !e) return;
            if (e.button !== undefined && e.button !== 0) return;
            if (e.ctrlKey || e.metaKey) return;
            if (String(region.id).startsWith('expected-')) return;
            if (e.target && e.target.closest?.('[part~=region-handle]')) return;
            const rect = this.waveform.getWrapper().getBoundingClientRect();
            const relativeX = Math.max(0, Math.min((e.clientX - rect.left) / rect.width, 1));
            this.cancelAudition();
            this.seekTo(relativeX * this.waveform.getDuration());
        },

        /**
         * WaveSurfer scrolls a dragged region into view on every pointer move: its start when
         * that is off-screen, else its end.  A region wider than the view always has one of them
         * off-screen, so a whole-region drag while zoomed in flipped the view between the two.
         * Wider regions now follow their leading edge instead: the edge the drag moves towards
         * (start when dragging left, end when dragging right, fixed for the whole drag) is kept
         * DRAG_EDGE_MARGIN of the view in from the screen edge, so what lies ahead of the track
         * (e.g. the previous track it is being moved up to) scrolls into sight.
         *
         * Depends on the vendored WaveSurfer 7.8.10 (backend/static/vendor/): the regions plugin
         * calls its own `adjustScroll(region)` while dragging, and `getWrapper().parentElement`
         * is the element that scrolls. Re-check both when updating the vendored version.
         */
        tameRegionDragScroll(waveform, regions) {
            const follow = regions.adjustScroll?.bind(regions);
            if (!follow) return;
            const drags = new WeakMap();   // region -> { start, dir } for the drag in progress
            // Where the region was when the pointer went down, so the first move knows its direction
            regions.on?.('region-created', region => region.element?.addEventListener('pointerdown',
                () => drags.set(region, { start: region.start, dir: 0 })));
            regions.on?.('region-updated', region => drags.delete(region));   // drag ended
            regions.adjustScroll = region => {
                const view = waveform.getWrapper?.()?.parentElement;
                const width = region?.element?.getBoundingClientRect?.().width || 0;
                if (!view || width <= view.clientWidth) { follow(region); return; }
                const drag = drags.get(region) || { start: region.start, dir: 0 };
                if (!drag.dir && region.start !== drag.start) drag.dir = region.start < drag.start ? -1 : 1;
                drags.set(region, drag);
                if (!drag.dir) return;
                const pxPerSec = view.scrollWidth / (waveform.getDuration?.() || 1);
                const margin = view.clientWidth * DRAG_EDGE_MARGIN;
                view.scrollLeft = drag.dir < 0
                    ? region.start * pxPerSec - margin
                    : region.end * pxPerSec - (view.clientWidth - margin);
            };
        },

        /**
         * The regions plugin ends a drag only on a document pointerup/pointercancel and its
         * pointermove never checks `buttons`; a second pointerdown on the same element also
         * overwrites the remover of the first drag's listeners. If a pointerup is lost (macOS
         * Ctrl+click opening our context menu, a fast double-click) the region stays glued to
         * the pointer. This ends such a drag with a synthetic document pointerup: when a
         * press arrives while one is still active, or a move arrives with no button held.
         * Document listeners are installed once per app, however often the waveform reloads.
         */
        guardRegionDragRelease(regions) {
            if (!this._regionDragGuard) {
                const guard = this._regionDragGuard = markRaw({ active: false });
                guard.endDrag = event => {
                    guard.active = false;
                    const init = { bubbles: true, clientX: event.clientX, clientY: event.clientY };
                    document.dispatchEvent(typeof PointerEvent === 'function'
                        ? new PointerEvent('pointerup', init) : new MouseEvent('pointerup', init));
                };
                document.addEventListener('pointermove', event => {
                    if (guard.active && event.buttons === 0) guard.endDrag(event);
                }, true);
                // Real or synthetic releases both clear the flag
                for (const type of ['pointerup', 'pointercancel']) {
                    document.addEventListener(type, () => { guard.active = false; }, true);
                }
            }
            const guard = this._regionDragGuard;
            // Capture phase: runs before the plugin's own (and the resize handles') listeners
            regions.on?.('region-created', region => region.element?.addEventListener('pointerdown', event => {
                if (event.button !== 0) return;
                if (guard.active) guard.endDrag(event);
                guard.active = true;
            }, true));
        },

        /**
         * Track WaveSurfer's scroll position for the custom scrollbar (its scroll element wraps
         * the waveform wrapper) and zoom on Cmd/Ctrl + wheel. Everything bound here belongs to
         * this waveform and is removed when it is destroyed.
         */
        bindWaveScrollbar(waveform) {
            const scroller = waveform.getWrapper?.()?.parentElement;
            if (!scroller) return;
            this._waveScroller = markRaw(scroller);
            const update = () => {
                if (waveform !== this.waveform) return;
                this.waveScrollable = scroller.scrollWidth - scroller.clientWidth > WAVE_SCROLLABLE_MIN_OVERFLOW_PX;
                const total = scroller.scrollWidth || 1;
                const start = Math.max(0, scroller.scrollLeft / total);
                const end = Math.min(1, (scroller.scrollLeft + scroller.clientWidth) / total);
                if (Math.abs(start - this.waveView.start) > WAVE_VIEW_EPSILON || Math.abs(end - this.waveView.end) > WAVE_VIEW_EPSILON) {
                    this.waveView = { start, end };
                }
            };
            scroller.addEventListener('scroll', update, { passive: true });
            for (const ev of ['zoom', 'redraw', 'ready']) waveform.on(ev, update);
            // ⌘/Ctrl + wheel and trackpad pinch zoom the waveform around the pointer; plain wheel keeps
            // scrolling the page. Bound on the area around the waveform (it also holds the scrollbar and
            // the loading overlay), so Ctrl + wheel never zooms the page anywhere over it.
            const area = document.getElementById('waveform-area');
            // Chromium and Firefox send a pinch as Ctrl + wheel; WebKit (Safari, WKWebView) sends
            // non-standard gesture events whose `scale` is cumulative since gesturestart.
            let gestureActive = false, gestureStartZoom = 0, lastGesture = null;
            const wheel = event => {
                if (waveform !== this.waveform) return;
                if (event.ctrlKey || event.metaKey) {
                    event.preventDefault();
                    // If WebKit ever sends both for one pinch, the gesture alone zooms (no double zoom)
                    if (!gestureActive) this.wheelZoom(event, scroller);
                    return;
                }
                // A horizontal swipe over the waveform scrolls the view by hand: playback must stop pulling
                // it back. Shift + wheel is horizontal scrolling too, though browsers may report it as deltaY.
                // Never prevented. Over the scrollbar or the overlay nothing scrolls, so following stays.
                const horizontal = event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY);
                const overWaveform = document.getElementById('waveform')?.contains?.(event.target) ?? true;
                if (horizontal && overWaveform && this.waveScrollable) this.followPlayhead(false);
            };
            // Gesture listeners sit on the area (scrollbar, overlay) and on the scroller inside WaveSurfer's
            // shadow root, in case WebKit's gesture events are not composed and never leave it. An event that
            // does bubble from the scroller to the area is handled once: a second pass would zoom again, since
            // WaveSurfer rounds the rendered width up and the zoom read back is never exactly the one set.
            const firstSight = event => {
                if (event === lastGesture) return false;
                lastGesture = event;
                return true;
            };
            const gestureStart = event => {
                if (waveform !== this.waveform || !firstSight(event)) return;
                event.preventDefault();   // else Safari zooms the whole page
                const duration = waveform.getDuration();
                // Before the duration is known there is no zoom to scale: ignore this pinch (else its
                // changes would aim at 0 px/s once loaded and snap the view to fit)
                gestureActive = duration > 0;
                gestureStartZoom = gestureActive ? scroller.scrollWidth / duration : 0;
            };
            const gestureChange = event => {
                if (waveform !== this.waveform || !gestureActive || !firstSight(event)) return;
                event.preventDefault();
                this.zoomAroundPointer(gestureStartZoom * event.scale, event.clientX, scroller);
            };
            // Also on the document (capture): a pinch can end outside the area (the scrollbar hides at fit),
            // and a missed gestureend would leave Ctrl + wheel swallowed. Ending twice is harmless.
            const gestureEnd = () => { gestureActive = false; };
            const gestureTargets = [area, scroller].filter(Boolean);
            area?.addEventListener('wheel', wheel, { passive: false });
            for (const target of gestureTargets) {
                target.addEventListener('gesturestart', gestureStart, { passive: false });
                target.addEventListener('gesturechange', gestureChange, { passive: false });
                target.addEventListener('gestureend', gestureEnd);
            }
            document.addEventListener('gestureend', gestureEnd, true);
            waveform.on('destroy', () => {
                scroller.removeEventListener('scroll', update);
                area?.removeEventListener('wheel', wheel);
                for (const target of gestureTargets) {
                    target.removeEventListener('gesturestart', gestureStart);
                    target.removeEventListener('gesturechange', gestureChange);
                    target.removeEventListener('gestureend', gestureEnd);
                }
                document.removeEventListener('gestureend', gestureEnd, true);
            });
        },

        /** Zoom by a wheel delta, keeping the moment under the pointer in place. */
        wheelZoom(event, scroller) {
            const duration = this.waveform?.getDuration();
            if (!duration || !scroller.clientWidth) return;
            const lines = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;   // lines/pages -> px
            const dy = Math.max(-200, Math.min(200, event.deltaY * lines));
            const shown = scroller.scrollWidth / duration;          // current pixels per second
            this.zoomAroundPointer(shown * Math.exp(-dy * WHEEL_ZOOM_RATE), event.clientX, scroller);
        },

        /** Zoom to `target` px/s (clamped to fit..max), keeping the moment under `clientX` in place. */
        zoomAroundPointer(target, clientX, scroller) {
            const duration = this.waveform?.getDuration();
            if (!duration || !scroller.clientWidth) return;
            const fit = fitToWidthZoom(scroller.clientWidth, duration);   // zoomed all the way out
            const shown = scroller.scrollWidth / duration;          // current pixels per second
            const next = Math.max(fit, Math.min(MAX_ZOOM_PX_PER_SEC, target));
            if (Math.abs(next - shown) < shown * WHEEL_ZOOM_MIN_RELATIVE_STEP) return;
            // At a clamp bound the rendered width is rounded up to whole pixels, so `shown` is never exactly
            // the bound: within one pixel of the bound counts as already there (else every further wheel
            // event at the limit would re-render and stop following the playhead)
            const atBound = next === fit || next === MAX_ZOOM_PX_PER_SEC;
            if (atBound && Math.abs(next - shown) * duration <= 1) return;
            this.followPlayhead(false);   // the user is looking elsewhere now: playback must not pull the view back
            const rect = scroller.getBoundingClientRect();
            // A gesture event without a pointer position (macOS sends one; other WebKit ports may not) anchors at the view centre
            const x = Number.isFinite(clientX) ? clientX - rect.left : scroller.clientWidth / 2;
            const time = (scroller.scrollLeft + x) / shown;
            this.currentZoom = next;
            this.waveform.zoom(next);
            scroller.scrollLeft = time * (scroller.scrollWidth / duration) - x;
        },

        /** Scrollbar: drag the thumb, or press the track to centre the view there. */
        waveScrollbarDown(event) {
            const bar = event.currentTarget, scroller = this._waveScroller;
            if (!scroller || event.button > 0) return;
            const rect = bar.getBoundingClientRect();
            const view = this.waveView;
            const thumb = waveThumbGeometry(view, rect.width);
            const pointerX = event.clientX - rect.left;
            const scrollToThumbLeft = left => {
                scroller.scrollLeft = waveStartForThumbLeft(left, view, rect.width) * scroller.scrollWidth;
            };
            // Decided on the drawn thumb (which has a minimum width), not on the true visible span
            const onThumb = pointerX >= thumb.left && pointerX <= thumb.left + thumb.width;
            // Where in the thumb the pointer holds it, in pixels (a track press grabs the thumb's middle)
            const grabPx = onThumb ? pointerX - thumb.left : thumb.width / 2;
            if (!onThumb) scrollToThumbLeft(pointerX - grabPx);
            this.followPlayhead(false);   // scrolling by hand: playback must not pull the view back
            bar.classList.add('dragging');
            try { bar.setPointerCapture(event.pointerId); } catch { /* keep dragging without capture */ }
            const move = e => scrollToThumbLeft(e.clientX - rect.left - grabPx);
            const up = () => {
                bar.classList.remove('dragging');
                bar.removeEventListener('pointermove', move);
                bar.removeEventListener('pointerup', up);
                bar.removeEventListener('pointercancel', up);
                bar.removeEventListener('lostpointercapture', up);   // bar hidden or replaced mid-drag
            };
            bar.addEventListener('pointermove', move);
            bar.addEventListener('pointerup', up);
            bar.addEventListener('pointercancel', up);
            bar.addEventListener('lostpointercapture', up);
            event.preventDefault();
        },

        zoomIn() {
            if (this.waveform) {
                this.currentZoom = Math.min(this.effectiveZoom() * 1.5, MAX_ZOOM_PX_PER_SEC);
                this.waveform.zoom(this.currentZoom);
            }
        },

        /**
         * The zoom the waveform is really at: `currentZoom`, but never below fit-to-width (WaveSurfer
         * cannot draw narrower than the view). `currentZoom` is 0 when 'ready' measured a 0-wide view,
         * and then the first zoom-in must start from the live fit. Still 0 while the view has no width.
         */
        effectiveZoom() {
            return Math.max(this.currentZoom, this.fitZoom());
        },

        /** Custom properties the thumb's CSS positions it with (see waveThumbGeometry for the shared formula) */
        waveThumbStyle() {
            const { span, position } = waveThumbFractions(this.waveView);
            return { '--thumb-span': span, '--thumb-position': position };
        },

        /** The zoom-out floor for the current waveform: the whole recording across the view. */
        fitZoom() {
            const viewWidth = this._waveScroller?.clientWidth || document.getElementById('waveform')?.offsetWidth;
            return fitToWidthZoom(viewWidth, this.waveform?.getDuration?.());
        },

        /**
         * Whether playback scrolls the view to keep the playhead in sight (WaveSurfer's autoScroll).
         * Set on the options object itself: the renderer shares it, and setOptions() would re-render.
         * Per waveform: a rebuilt waveform starts following again.
         */
        followPlayhead(follow) {
            if (this.waveform?.options) this.waveform.options.autoScroll = follow;
        },

        zoomOut() {
            if (this.waveform) {
                this.currentZoom = Math.max(this.effectiveZoom() / 1.5, this.fitZoom());
                this.waveform.zoom(this.currentZoom);
            }
        },

        destroyWaveform() {
            this.waveformLoading = false;   // an in-flight initWaveform returns silently once stale
            this.removeClickStrip();
            if (this.waveform) {
                this.waveform.destroy();
                this.waveform = null;
                this.waveformRegions = null;
            }
            this._waveScroller = null;
            this.waveScrollable = false;
            this.waveView = { start: 0, end: 1 };
            this.isPlaying = false;
            this.playTime = 0;
            this.playDuration = 0;
            this.playheadIdx = -1;
            this.playerNotice = '';
            this.playerInfo = '';
            this._audioSource = null;
            this._restoreZoom = null;
            this.playerBuffering = false;
            this.waveformLoading = false;   // a build that was abandoned must not leave "Loading waveform..." up
            this.clearFallback();
            this._pendingSeek = null;
            this._auditionStop = null;
        },

        /**
         * Process file with selected release
         */
        async processFile() {
            if (!this.currentFileId || !this.selectedRelease) return;

            const activeTracks = this.detectedTracks.filter(t => !t.ignored);

            if (activeTracks.length === 0) {
                this.notify('No tracks selected. Un-ignore at least one track to export.', { type: 'warning', timeout: 6000 });
                return;
            }

            const trackMapping = activeTracks.map((track, idx) => {
                const originalIdx = this.detectedTracks.indexOf(track);
                const discogsIdx = this.customMapping[originalIdx];
                const discogsTrack = this.selectedRelease.tracks[discogsIdx];
                return {
                    detected: track.number,
                    discogs: discogsTrack?.position || 'Unknown'
                };
            });

            const trackBoundaries = activeTracks.map(track => ({
                number: track.number,
                start: track.start,
                end: track.end,
                duration: track.duration,
                declick: track.declick || undefined   // per-track click removal; absent = the panel's strength
            }));

            // Marked before the request: removeFile checks the file's own status, and another
            // file may be opened while the server is still answering.
            const file = this.uploadedFiles.find(f => f.id === this.currentFileId);
            const previousStatus = file?.status;
            try {
                this.isProcessing = true;
                this.processingProgress = 0.1;
                this.processingMessage = 'Starting...';
                this.lastProgressAt = Date.now();
                if (file) file.status = 'processing';

                const response = await fetch('/api/process', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        file_id: this.currentFileId,
                        release_id: this.selectedRelease.id,
                        track_mapping: trackMapping,
                        reversed: this.trackMappingReversed,
                        track_boundaries: trackBoundaries,
                        output_format: this.outputFormat,
                        rumble_filter: this.rumbleFilter,
                        declick: this.declick,
                        hum_filter: this.humFilter,
                        hum_freq: this.humFreq,
                        prefix_part_titles: this.prefixPartTitles !== false,
                        split_works: this.splitWorks,
                        custom_tracks: this.customTracksPayload()
                        // album_description is left out: the server uses the saved setting, so a box
                        // ticked in Settings and then cancelled never turns the lookups on
                    })
                });

                const data = await response.json();
                if (!response.ok || !data.job_id) {
                    throw new Error(this.detailText(data.detail) || 'Failed to start processing');
                }
                console.log('Processing started:', data);
                this.currentJobId = data.job_id;
                this.startProcessPolling(data.job_id);
            } catch (error) {
                console.error('Processing failed:', error);
                if (file && file.status === 'processing') file.status = previousStatus;
                this.stopProcessPolling();
                this.isProcessing = false;
                this.processingProgress = 0;
                this.processingMessage = '';
                this.notifyError('Processing failed', error);
            }
        },

        startProcessPolling(jobId) {
            this.stopProcessPolling();

            this.processPollTimer = setInterval(async () => {
                if (!this.isProcessing || !jobId) {
                    this.stopProcessPolling();
                    return;
                }

                try {
                    const response = await fetch(`/api/process/${jobId}`);
                    if (!response.ok) {
                        return;
                    }

                    const job = await response.json();

                    if (job.status === 'processing') {
                        this.processingProgress = Math.max(this.processingProgress, job.progress || 0.1);
                        this.processingMessage = job.message || 'Processing...';
                        return;
                    }

                    if (job.status === 'complete') {
                        this.stopProcessPolling();
                        this.processingProgress = 1.0;
                        this.processingMessage = 'Complete!';
                        this.isProcessing = false;

                        const tracks = Array.isArray(job.tracks) ? job.tracks : [];
                        if (tracks.length > 0) {
                            this.successMessage = `✅ ${tracks.length} tracks saved to your VinylFlow/output folder\n\nTracks: ${tracks.join(', ')}`;
                        } else {
                            this.successMessage = '✅ Processing complete. Files saved to your VinylFlow/output folder.';
                        }

                        const file = this.uploadedFiles.find(f => f.id === job.file_id);
                        if (file) {
                            file.status = 'completed';
                            if (file.in_place) this.loadImportList();
                        }
                        return;
                    }

                    if (job.status === 'error') {
                        this.stopProcessPolling();
                        this.isProcessing = false;
                        this.processingMessage = `Error: ${job.error || 'Unknown error'}`;

                        const file = this.uploadedFiles.find(f => f.id === job.file_id);
                        if (file) {
                            file.status = 'error';
                        }

                        this.notify(`Processing error: ${job.error || 'Unknown error'}`, { type: 'error' });
                    }
                } catch (error) {
                    console.warn('Process polling failed:', error);
                }
            }, 1500);
        },

        stopProcessPolling() {
            if (this.processPollTimer) {
                clearInterval(this.processPollTimer);
                this.processPollTimer = null;
            }
            this.currentJobId = null;
        },

        /**
         * Reset UI for next file
         */
        resetForNextFile() {
            this.stopProcessPolling();
            this.successMessage = '';
            this.isProcessing = false;
            this.clearEditState();
            this.resetSearchResults();
            this.searchLoading = false;
            this.searchSeq++;
            this.searchQuery = '';
            this.processingProgress = 0;
            this.processingMessage = '';

            // Without this a playing fallback <audio> or waveform would go on with nothing to control it
            // (selectFile destroys it itself, but with no next file nothing else does)
            this.destroyWaveform();
            const nextFile = this.uploadedFiles.find(f => f.status === 'uploaded');
            if (nextFile) {
                this.selectFile(nextFile.id);
            } else {
                this.currentFileId = null;
                this.currentFile = null;
            }
        },

        /**
         * Clean filename for Discogs search
         */
        cleanFilename(filename) {
            // Remove all supported extensions
            let name = filename.replace(/\.(wav|aiff|aif)$/i, '');
            name = name.replace(/[-_]+/g, ' ');
            name = name.replace(/\s+/g, ' ').trim();
            return name;
        },

        formatSize(bytes) {
            if (!bytes) return '0 B';
            const k = 1024;
            const sizes = ['B', 'KB', 'MB', 'GB'];
            const i = Math.floor(Math.log(bytes) / Math.log(k));
            return Math.round(bytes / Math.pow(k, i) * 100) / 100 + ' ' + sizes[i];
        },

        formatDuration(seconds) {
            if (!seconds) return '0:00';
            const mins = Math.floor(seconds / 60);
            const secs = Math.floor(seconds % 60);
            return `${mins}:${secs.toString().padStart(2, '0')}`;
        },

        formatTime(seconds) {
            return this.formatDuration(seconds);
        },

        statusClass(status) {
            switch (status) {
                case 'uploaded': return 'text-blue-600 font-medium';
                case 'analyzed': return 'text-purple-600 font-medium';
                case 'processing': return 'text-yellow-600 font-medium';
                case 'completed': return 'text-green-600 font-medium';
                case 'error': return 'text-red-600 font-medium';
                default: return 'text-gray-600';
            }
        }
    };
}
