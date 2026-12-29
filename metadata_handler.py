"""
VinylFlow - Metadata Handling Module

Handles Discogs API integration, metadata tagging, and cover art embedding.
Manages release searches, track mapping, and file tagging for FLAC, MP3, and AIFF.
"""

import re
import copy
import logging
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
from typing import List, Tuple, Optional
from io import BytesIO

import requests
import discogs_client
from discogs_client.exceptions import HTTPError
from mutagen.flac import FLAC, Picture
from mutagen.mp3 import MP3
from mutagen.id3 import (
    ID3, TIT1, TIT2, TPE1, TPE2, TPE3, TALB, TCMP, TCOM, TDRC, TMCL, TRCK, TPOS, TPUB, COMM, APIC, TXXX,
)
from mutagen.aiff import AIFF
from PIL import Image
from config import DEFAULT_TRACK_NUMBERING
from album_description import DIGITIZED_COMMENT, AlbumDescriptions
from track_matching import match_tracklists, parse_duration

from release_credits import (
    VARIOUS_ARTISTS,
    Credit,
    artist_from_credits,
    artist_names,
    classify_credits,
    credits_for_track,
    is_various,
    join_artist_names,
    lone_artist_composer,
    parse_credits,
    performer_text,
)

logger = logging.getLogger(__name__)

# requests' ``timeout=(connect, read)``.  The read timeout applies per socket read, so a slow reply
# that keeps making progress is never cut; only a stalled connection is.
DISCOGS_CONNECT_TIMEOUT_S = 10
DISCOGS_READ_TIMEOUT_S = 30


# Discogs' header authentication: "Authorization: Discogs token=<token>". Used instead of the
# library's ``?token=`` query parameter, which put the token into every request URL and so into the
# text of connection errors, logs and the error details the API returns.
DISCOGS_AUTHORIZATION_FORMAT = "Discogs token={token}"


class TimeoutRequestsFetcher(discogs_client.fetchers.Fetcher):
    """discogs_client fetcher that gives every request a timeout and sends the token in a header.

    discogs_client 2.3.0 calls ``requests.request`` without a timeout, so a stalled Discogs connection
    would hang the worker thread forever (search, release fetch, lazy attribute fetches, donor lookups).
    The library has no timeout option, so ``make_discogs_client`` swaps this in for the client's
    private ``_fetcher``.  Re-check both on a discogs_client upgrade.  A timeout raises
    ``requests.exceptions.Timeout``, handled like any other connection failure.

    The token is sent as ``Authorization: Discogs token=<token>``, never as ``?token=`` (which would
    appear in connection-error text and logs).  A missing or blank token sends no header; surrounding whitespace is stripped.  ``requests``
    drops the Authorization header when a redirect leaves the host (``rebuild_auth``); that is wanted.
    """

    def __init__(self, user_token=None):
        self.user_token = user_token

    def fetch(self, client, method, url, data=None, headers=None, json=True):
        # Copy: the caller's dict (the library's User-Agent / Content-Type) is never modified.
        request_headers = dict(headers) if headers else {}
        # Stripped: a pasted token often ends in a newline, and requests refuses such a header value
        # with an InvalidHeader whose text quotes it (token included).  Tokens contain no spaces.
        token = (self.user_token or "").strip()
        if token:
            request_headers["Authorization"] = DISCOGS_AUTHORIZATION_FORMAT.format(token=token)
        resp = requests.request(
            method, url, data=data, headers=request_headers or None,
            timeout=(DISCOGS_CONNECT_TIMEOUT_S, DISCOGS_READ_TIMEOUT_S),
        )
        return resp.content, resp.status_code


def make_discogs_client(user_agent: str, user_token: str):
    """A ``discogs_client.Client`` whose requests time out (see ``TimeoutRequestsFetcher``).

    If the library no longer has the ``_fetcher`` attribute, warn and return the client unchanged.
    """
    client = discogs_client.Client(user_agent, user_token=user_token)
    if not hasattr(client, "_fetcher"):
        logger.warning("discogs_client has no _fetcher attribute: Discogs requests run without a timeout")
        return client
    client._fetcher = TimeoutRequestsFetcher(user_token)
    return client


@dataclass(frozen=True)
class TagSet:
    """Format-neutral logical tags for one Track of a Release.

    Computed once per file via ``MetadataHandler._build_tag_set``; written
    by format-specific applicators (``_apply_vorbis`` for FLAC,
    ``_apply_id3`` for MP3/AIFF).  Adding a new field touches the
    builder + both applicators — no per-format tagger to keep in sync.

    ``disc_number`` is only populated for the "sequential_disc_per_lp" scheme.
    When set, ``track_number`` is the sequential position within that LP and
    ``vinyl_position`` preserves the original "A1"/"B2" label.
    ``track_total`` / ``disc_total`` are likewise only set for that scheme:
    tracks on this LP, and LPs in the release.
    When ``disc_number`` is None the "vinyl" scheme is active and
    ``track_number`` carries the raw vinyl position (e.g. "A1").
    """

    artist: str
    album: str
    title: str
    track_number: str
    year: Optional[int]
    label: Optional[str]
    release_id: int
    comment: str = DIGITIZED_COMMENT
    cover_data: Optional[bytes] = None
    disc_number: Optional[str] = None
    vinyl_position: Optional[str] = None
    track_total: Optional[str] = None
    disc_total: Optional[str] = None
    album_artist: Optional[str] = None
    compilation: bool = False
    # Umbrella (index track) title when the file is one of its parts.
    work: Optional[str] = None
    # Classical releases only (see ``release_credits``); empty otherwise.
    composers: Tuple[str, ...] = ()
    conductors: Tuple[str, ...] = ()
    ensembles: Tuple[str, ...] = ()
    performers: Tuple[Tuple[str, str], ...] = ()  # (name, instrument or empty)


def position_sort_key(position: str):
    """Sort key for vinyl positions: side, track number, sub-track (B6.1 after B5, before B6.2)."""
    m = re.match(r'^([A-Z]+)(\d+)(?:[.\-](\d+))?', position or "")
    if not m:
        return (position or "", 0, 0)
    return (m.group(1), int(m.group(2)), int(m.group(3) or 0))


class ReleaseNotFound(Exception):
    """Discogs answered that the release does not exist (HTTP 404)."""


# A lettered vinyl position a part, a custom track or a renamed track may have: side letters + number,
# optionally a sub-index ("A2", "B4a", "B4.a", "B4-a", "B4.1", "B4-2").  The request model (api.CUSTOM_TRACK_POSITION)
# and app.js (POSITION_RE) use the same pattern, so a rename never reaches the server as a 422.
PART_POSITION_PATTERN = re.compile(r"^[A-Z]+\d+(?:[.\-]?[a-z]+|[.\-]\d+)?$")


class DiscogsTrack:
    """Represents a track from Discogs release."""

    def __init__(self, position: str, title: str, duration: str = "", parts: Optional[List[dict]] = None, artist: str = "",
                 credits: Optional[List[Credit]] = None, raw_position: str = "",
                 artist_names: Tuple[str, ...] = ()):
        """
        Initialize Discogs track.

        Args:
            position: Vinyl position (e.g., "A1", "B2")
            title: Track title
            duration: Track duration (e.g., "5:24")
            parts: For an umbrella track (a Discogs index track such as a suite),
                its sub-tracks as ``{position, title, duration}``
            artist: The track's own artist(s) when Discogs lists them (compilations)
            credits: Track-level credits (Discogs ``extraartists``)
            raw_position: Position as Discogs wrote it (credit track ranges use it)
            artist_names: The track's own artists, one name each (``artist`` joins them)
        """
        self.position = position
        self.artist = artist
        self.credits = list(credits or [])
        self.raw_position = raw_position or position
        self.artist_names = tuple(artist_names)
        self.parts = list(parts or [])
        self.shares_position = False  # a part position is also another track's (set by DiscogsRelease)
        self.work: Optional[str] = None  # umbrella title, set on a track resolved from a part
        self.custom = False  # added by the user (``with_custom_tracks``), not listed on Discogs
        self.title = title
        self.duration_str = duration
        self.duration_seconds = self._parse_duration(duration)

    @property
    def splittable(self) -> bool:
        """An umbrella (index) track can be split into parts only when every part has a lettered
        vinyl position (numeric or empty ones cannot be numbered, sided or named), the positions
        are distinct, and none is another track's position on the release (``shares_position``,
        set by the release): duplicates would give two rows and files the same name."""
        positions = [(p.get("position") or "").strip() for p in self.parts]
        return (bool(positions) and all(PART_POSITION_PATTERN.match(p) for p in positions)
                and len(set(positions)) == len(positions) and not self.shares_position)

    def _parse_duration(self, duration_str: str) -> Optional[float]:
        """Parse duration string to seconds."""
        if not duration_str:
            return None

        try:
            # Handle formats like "5:24" or "1:05:24"
            parts = duration_str.split(":")
            if len(parts) == 2:
                minutes, seconds = parts
                return int(minutes) * 60 + int(seconds)
            elif len(parts) == 3:
                hours, minutes, seconds = parts
                return int(hours) * 3600 + int(minutes) * 60 + int(seconds)
        except:
            pass

        return None

    def __repr__(self):
        duration = f" ({self.duration_str})" if self.duration_str else ""
        return f"{self.position}. {self.title}{duration}"


class DiscogsRelease:
    """Represents a Discogs release."""

    def __init__(self, release):
        """
        Initialize from discogs_client Release object.

        Args:
            release: discogs_client Release object
        """
        self.id = release.id
        self.title = release.title
        self.year = getattr(release, "year", "")

        # Get URI for Discogs link - construct from release ID
        self.uri = f"/release/{release.id}"

        # Get artists
        artists = getattr(release, "artists", [])
        self.artist = join_artist_names(artists) or "Unknown Artist"
        self.artist_names = artist_names(artists)

        # Handle various artists
        self.various_artists = is_various(self.artist)

        # Genres and release-level credits (Discogs ``extraartists``); classical tags use them.
        # Read from the raw payload, which the fields above have loaded: discogs_client refreshes
        # on any key the payload lacks, one more Discogs request. Plain fakes set attributes.
        payload = getattr(release, "data", None)
        if not isinstance(payload, dict):
            payload = {"genres": getattr(release, "genres", None), "extraartists": getattr(release, "credits", None),
                       "master_id": getattr(release, "master_id", None),
                       "images": getattr(release, "images", None)}
        self.genres = list(payload.get("genres") or [])
        self.credits = parse_credits(payload.get("extraartists"))
        # From the raw payload too: attribute reads of a missing key would refresh from Discogs.
        self.master_id = payload.get("master_id") or None

        # Get label
        labels = getattr(release, "labels", [])
        self.label = labels[0].name if labels else ""

        # Get format
        formats = getattr(release, "formats", [])
        self.format = formats[0]["name"] if formats else ""

        # Get images
        # (raw payload as well: a missing key would make discogs_client refetch the release)
        self.images = payload.get("images") or []
        self.cover_url = self.images[0]["uri"] if self.images else None

        # Parse tracklist
        self.tracks = self._parse_tracklist(getattr(release, "tracklist", []), debug=False)

    def _parse_tracklist(self, tracklist, debug=False) -> List[DiscogsTrack]:
        """Parse Discogs tracklist to DiscogsTrack objects."""
        tracks = []
        sequential_tracks = []

        for track in tracklist:
            # type_ and sub_tracks exist only in the raw payload (discogs_client's
            # Track has no attributes for them); plain fakes may set attributes.
            raw = getattr(track, "data", None)
            raw = raw if isinstance(raw, dict) else {}
            kind = raw.get("type_", getattr(track, "type_", "")) or ""
            position = getattr(track, "position", "")
            title = getattr(track, "title", "Unknown")
            duration = getattr(track, "duration", "")
            track_artist = join_artist_names(getattr(track, "artists", None) or [])
            track_credits = parse_credits(getattr(track, "credits", None))
            extras = {
                "artist": track_artist, "credits": track_credits, "raw_position": position,
                "artist_names": artist_names(getattr(track, "artists", None) or []),
            }
            parts = None

            # Skip Discogs side-heading entries (type_='heading').
            if kind == "heading":
                continue

            # An index track (a suite, e.g. "Feel The Benefit" over B4-B6) has no
            # position itself; its parts are sub_tracks. Keep it as one umbrella
            # track at its first part's position, lasting as long as all parts.
            if kind == "index":
                umbrella = self._umbrella(raw, getattr(track, "sub_tracks", None), title, duration)
                if umbrella is None:
                    continue
                position, duration, parts = umbrella
                extras["raw_position"] = position

            # Handle vinyl positions — letter(s) followed by digits, with an optional
            # sub-track suffix such as ".1" or "-2" (e.g. "B6.1", "B6.2").
            if position and re.match(r"^[A-Z]+\d+", position):
                tracks.append(DiscogsTrack(position, title, duration, parts, **extras))
            # Handle repeated letters (A, AA, AAA -> A1, A2, A3)
            elif position and re.match(r"^([A-Z])\1*$", position):
                letter = position[0]
                count = len(position)
                vinyl_pos = f"{letter}{count}"
                tracks.append(DiscogsTrack(vinyl_pos, title, duration, parts, **extras))
            # Handle sequential numbers (1, 2, 3, 4)
            elif position and re.match(r"^\d+$", position):
                sequential_tracks.append((int(position), title, duration, parts, extras))
            # Empty position — only treat as sequential when NO standard-position tracks
            # have been found yet.  If vinyl-position tracks already exist, an empty
            # position almost certainly means a side-heading (e.g. "Shaolin Sword"),
            # not an actual track.
            elif not position and title and title.lower() not in ["tracklist", "notes"]:
                sequential_tracks.append((len(sequential_tracks) + 1, title, duration, parts, extras))

        # Only convert sequential-number tracks to vinyl positions when the tracklist
        # has NO standard letter-position tracks at all.  This prevents side headings
        # (which Discogs stores with empty positions alongside real A1/B1 tracks) from
        # being synthesised into duplicate "A1"/"B1" entries.
        if sequential_tracks and not tracks:
            sequential_tracks.sort(key=lambda x: x[0])
            total = len(sequential_tracks)
            half = (total + 1) // 2
            for idx, (num, title, duration, parts, extras) in enumerate(sequential_tracks, 1):
                vinyl_pos = f"A{idx}" if idx <= half else f"B{idx - half}"
                tracks.append(DiscogsTrack(vinyl_pos, title, duration, parts, **extras))

        # Sort by letter prefix then by leading integer, so positions like "B6.1" and
        # "B6.2" land after "B5" rather than before "B1".
        if tracks:
            tracks.sort(key=lambda t: position_sort_key(t.position))

        for umbrella in tracks:
            if umbrella.parts:
                others = set()
                for other in tracks:
                    if other is not umbrella:
                        others.add(other.position.strip())
                        others.update(p["position"] for p in other.parts)
                umbrella.shares_position = any(p["position"] in others for p in umbrella.parts)
        return tracks

    @staticmethod
    def _umbrella(raw: dict, sub_attr, title: str, duration: str):
        """(position, duration, parts) for an index track, or None without usable parts."""
        subs = raw.get("sub_tracks") if raw else None
        if subs is None and sub_attr:
            subs = [getattr(t, "data", None) or {"position": getattr(t, "position", ""),
                    "title": getattr(t, "title", ""), "duration": getattr(t, "duration", "")} for t in sub_attr]
        parts = [{"position": str(t.get("position") or "").strip(), "title": str(t.get("title") or ""),
                  "duration": str(t.get("duration") or "")} for t in subs or [] if isinstance(t, dict)]
        positioned = [p for p in parts if p["position"]]
        if not positioned:
            return None
        # "B4a" / "B4.1" parts share the base "B4"; "B4", "B5", "B6" start at "B4".
        m = re.match(r"^([A-Z]+\d+|\d+)", positioned[0]["position"])
        position = m.group(1) if m else positioned[0]["position"]
        if not duration:
            secs = [DiscogsTrack._parse_duration(None, p["duration"]) for p in parts]
            if secs and all(secs):
                total = int(sum(secs))
                duration = f"{total // 60}:{total % 60:02d}" if total < 3600 else \
                    f"{total // 3600}:{total % 3600 // 60:02d}:{total % 60:02d}"
        return position, duration, parts

    def display_summary(self) -> str:
        """Get formatted summary for display."""
        track_list = ", ".join([t.position for t in self.tracks])
        return (
            f"{self.artist} - {self.title} ({self.year}) [{self.format}] - {self.label}\n"
            f"Tracks: {track_list}"
        )

    def __repr__(self):
        return f"DiscogsRelease({self.artist} - {self.title}, {len(self.tracks)} tracks)"


def with_custom_tracks(release: DiscogsRelease, custom_tracks, split_works=()) -> DiscogsRelease:
    """A per-job copy of ``release`` with the user's own tracks and renames applied.

    ``custom_tracks`` is ``[(position, title), ...]``.  A position the release already has
    gets the new title (duration, credits, artist and parts are kept); any other position
    becomes a new ``DiscogsTrack`` inserted in side/number order, credited to the release
    artist.  A position inside the parts of an index track the user split (and that can be split)
    renames that part, inside a copy of its umbrella; for any other work it is a new track.  The
    umbrella of a split work is one track here, so a new track sorts before or after the whole work,
    never inside it.  An umbrella shares its first part's position: that position means the
    part only for an umbrella listed in ``split_works`` (as in ``_find_discogs_track``),
    else the whole work.  The release is cached and shared between jobs, so it is never
    mutated.
    """
    split = set(split_works or [])
    result = copy.copy(release)
    tracks = list(release.tracks)
    for position, title in custom_tracks:
        top = next((i for i, t in enumerate(tracks)
                    if t.position == position and not (t.position in split and t.splittable)), None)
        part_owner = None
        if top is None:
            # Only the parts of a work the user split are rows the client shows (a hidden part of a
            # work that cannot be split must not be retitled by a custom track at its position)
            part_owner = next((i for i, t in enumerate(tracks)
                               if t.position in split and t.splittable
                               and any(p.get("position") == position for p in t.parts)), None)
        if top is not None:
            tracks[top] = copy.copy(tracks[top])
            tracks[top].title = title
        elif part_owner is not None:
            renamed = copy.copy(tracks[part_owner])
            renamed.parts = [{**p, "title": title} if p.get("position") == position else p
                             for p in renamed.parts]
            tracks[part_owner] = renamed
        else:
            key = position_sort_key(position)
            at = 0
            for i, t in enumerate(tracks):
                if position_sort_key(t.position) <= key:
                    at = i + 1
            # On a compilation the release artist is "Various": the new track has no artist of its own
            # then, so its ARTIST tag is left out rather than written as "Various".
            new_track = DiscogsTrack(position, title, artist="" if release.various_artists else release.artist)
            new_track.custom = True
            tracks.insert(at, new_track)
    result.tracks = tracks
    return result


class MetadataHandler:
    """Handles Discogs integration and metadata tagging."""

    def __init__(self, discogs_token: str, user_agent: str):
        """
        Initialize metadata handler.

        Args:
            discogs_token: Discogs API token
            user_agent: User agent string
        """
        self.discogs_token = discogs_token
        self.discogs_user_agent = user_agent
        self.client = make_discogs_client(user_agent, discogs_token)
        self.last_request_time = 0
        self.min_request_interval = 1.0  # Rate limiting: max 1 req/sec
        self._rate_limit_lock = threading.Lock()
        self._release_cache: "OrderedDict[int, DiscogsRelease]" = OrderedDict()
        self._release_cache_lock = threading.Lock()
        self._donor_cache: "OrderedDict[int, dict]" = OrderedDict()
        self._donor_cache_lock = threading.Lock()
        self._donor_inflight: dict = {}  # release id -> Event set when its running lookup ends
        self.album_descriptions = AlbumDescriptions()

    RELEASE_CACHE_SIZE = 128
    DONOR_CACHE_SIZE = RELEASE_CACHE_SIZE  # finished length-donor reports kept (LRU)
    DONOR_WAIT_TIMEOUT_S = 120  # longest a second lookup waits for the running one before running its own
    DONOR_WAIT_SLICE_S = 1.0  # a waiter re-checks the cache this often (a stuck lookup's Event may never fire)
    # A donor length "disagrees" with the release's own when it differs by more than the larger of
    # this many seconds and this fraction of the release's length (a different mix or edit, or one
    # of the two lengths is wrong).  Such donors are demoted, never dropped.
    DISAGREE_MIN_S = 10
    DISAGREE_FRACTION = 0.05
    DONOR_VERSION_PAGES = 3  # max master-version pages read per search

    def reinitialize(self, discogs_token: str, user_agent: str):
        """
        Reinitialize Discogs client with new credentials.

        Args:
            discogs_token: New Discogs API token
            user_agent: New user agent string
        """
        self.discogs_token = discogs_token
        self.discogs_user_agent = user_agent
        self.client = make_discogs_client(user_agent, discogs_token)
        self.last_request_time = 0
        with self._release_cache_lock:
            self._release_cache.clear()
        with self._donor_cache_lock:
            self._donor_cache.clear()
        print(f"MetadataHandler reinitialized with new token")

    def _rate_limit(self):
        """Enforce rate limiting between requests.

        Lock-guarded: search runs on a worker thread (asyncio.to_thread) and
        can race the processing pipeline's Discogs fetches — an unguarded
        read-sleep-write would let bursts through.
        """
        with self._rate_limit_lock:
            now = time.time()
            elapsed = now - self.last_request_time
            if elapsed < self.min_request_interval:
                time.sleep(self.min_request_interval - elapsed)
            self.last_request_time = time.time()

    def clean_filename(self, filename: str) -> str:
        """
        Clean filename to use as search query.

        Args:
            filename: Input filename

        Returns:
            Cleaned search query
        """
        # Remove extension
        name = Path(filename).stem

        # Replace common separators with spaces
        name = re.sub(r"[-_]+", " ", name)

        # Remove extra spaces
        name = re.sub(r"\s+", " ", name).strip()

        return name

    def search_basic(self, query: str, max_results: int = 5, page: int = 1) -> List[dict]:
        """
        Search Discogs with ONE request and build basic results from the raw
        search payloads (no per-release fetch).

        Only each result's plain ``.data`` dict is read: attribute access on
        discogs_client objects can lazily fetch the full release.  Tracklists
        come later from get_release_by_id (GET /api/release/{id}).

        Args:
            query: Search query
            max_results: Results per page
            page: 1-based page of ``max_results`` results; past the last page is []

        Returns:
            List of dicts (id, artist, title, year, label, format, country,
            cover_url, uri, master_id)
        """
        self._rate_limit()
        results = self.client.search(query, type="release")
        # Page size goes on the list, not in the query: the library appends its own
        # per_page (default 50) to each page URL, so a per_page search field would
        # send Discogs two page sizes (and page 2 would start at result 51).
        results.per_page = max(1, int(max_results))
        try:
            hits = results.page(page)
        except HTTPError as e:
            if page > 1 and e.status_code == 404:  # Discogs' answer past the last page
                return []
            raise

        basic = []
        for result in hits[:max_results]:
            data = result.data
            rid = data.get("id")
            if rid is None:
                continue
            artist, title = self._split_search_title(data.get("title") or "")
            basic.append(
                {
                    "id": rid,
                    "artist": artist,
                    "title": title,
                    "year": data.get("year") or "",
                    "label": self._first(data.get("label")),
                    "format": self._first(data.get("format")),
                    "country": data.get("country") or "",
                    "cover_url": data.get("cover_image") or data.get("thumb") or None,
                    "uri": f"/release/{rid}",
                    "master_id": data.get("master_id") or None,
                }
            )
        return basic

    @staticmethod
    def _first(value) -> str:
        """First element of a list-valued search field (or the string itself)."""
        if isinstance(value, (list, tuple)):
            return str(value[0]) if value else ""
        return str(value) if value else ""

    @staticmethod
    def _split_search_title(full: str) -> Tuple[str, str]:
        """Split Discogs' "Artist - Title" search title (first " - " wins)."""
        if " - " in full:
            artist, title = full.split(" - ", 1)
            return artist.strip(), title.strip()
        return "Unknown Artist", full.strip()

    def get_release_by_id(self, release_id: int) -> Optional[DiscogsRelease]:
        """
        Get release by Discogs ID (served from a bounded in-memory cache).

        Args:
            release_id: Discogs release ID

        Returns:
            DiscogsRelease or None
        """
        try:
            return self._load_release(release_id)
        except Exception as e:
            print(f"Failed to fetch release {release_id}: {e}")
            return None

    def _load_release(self, release_id: int) -> DiscogsRelease:
        """``get_release_by_id`` that lets the Discogs error through (so a 404 can be told
        from an outage); same bounded cache."""
        key = int(release_id)
        with self._release_cache_lock:
            cached = self._release_cache.get(key)
            if cached is not None:
                self._release_cache.move_to_end(key)
                return cached

        self._rate_limit()
        release = DiscogsRelease(self.client.release(key))

        with self._release_cache_lock:
            self._release_cache[key] = release
            self._release_cache.move_to_end(key)
            while len(self._release_cache) > self.RELEASE_CACHE_SIZE:
                self._release_cache.popitem(last=False)
        return release

    @staticmethod
    def _year_of(value) -> Optional[int]:
        m = re.match(r"\s*(\d{4})", str(value or ""))
        return int(m.group(1)) if m else None

    def _master_versions(self, master_id: int):
        """``(versions, total)``: raw ``.data`` dicts of a master's versions (a few rate-limited
        pages) and the master's total version count (``None`` when Discogs did not say).

        Only ``.data`` is read from the library objects: attribute access could
        trigger a lazy fetch per version.  ``versions_url`` is derived from the
        master's ``resource_url`` so no request is spent on the master itself.
        """
        master = self.client.master(master_id)
        master.data["versions_url"] = f"{master.data['resource_url']}/versions"
        versions = master.versions
        versions.per_page = 100
        out: List[dict] = []
        self._rate_limit()
        pages = versions.pages  # one request; page 1 is kept by the library
        for page_no in range(1, min(int(pages or 0), self.DONOR_VERSION_PAGES) + 1):
            if page_no > 1:
                self._rate_limit()
            out.extend(v.data for v in versions.page(page_no))
        total = getattr(versions, "count", None)  # read from the pagination info already loaded
        return out, (int(total) if total else None)

    def _remember_donor_report(self, key: int, report: dict) -> None:
        """Store a finished report, evicting the least recently used beyond the cap."""
        with self._donor_cache_lock:
            self._donor_cache[key] = copy.deepcopy(report)  # callers get their own copies, never this one
            self._donor_cache.move_to_end(key)
            while len(self._donor_cache) > self.DONOR_CACHE_SIZE:
                self._donor_cache.popitem(last=False)

    def find_length_donor_report(
        self,
        release_id: int,
        max_fetches: int = 12,
        want: int = 3,
        on_progress=None,
    ) -> dict:
        """Find other pressings of the same master whose tracklists carry lengths.

        Walks the master's versions (same major format as the release first,
        then the rest; the release itself is skipped), fetching each
        candidate's tracklist through the cached ``get_release_by_id`` --
        at most ``max_fetches`` real fetches (cache hits are free) -- and stops
        early once ``want`` donors cover every missing length without disagreeing with the
        release's own.  Reports are cached per release id (LRU).  ``on_progress(checked, budget,
        found)`` is called from the calling thread.

        Returns ``{"donors": [...], "checked": versions examined, "versions": other versions
        the master has (None if unknown)}``; ``checked < versions`` means the budget ran out.
        A donor dict has release_id, label, year, country, format, matched (lengths it can
        supply), missing (tracks of this release without a length), lengths ({"<target index>":
        "m:ss"}, only for tracks missing one), ``positions`` ({"<target index>": Discogs position}, for
        every index named by ``lengths`` or the compared lists), and ``compared`` / ``disagree``: of the tracks both
        the release and the donor give a length for, how many were compared and how many differ
        by more than ``DISAGREE_MIN_S`` / ``DISAGREE_FRACTION`` (a different mix or edit, or one
        wrong length); ``compared_indexes`` / ``disagree_indexes`` list those tracks (keyed like
        ``lengths``) so a UI showing only some sides can recount.  Donors that agree come first, then most fills; a disagreeing donor is
        demoted, not dropped, because the release's own length may be the wrong one.  A donor that
        fills nothing is dropped.  Raises ``ReleaseNotFound`` for a 404 on the release itself, and
        other exceptions on Discogs errors (listing versions, or every donor fetch failing).  A
        lookup in which some fetch failed is not cached.
        """
        key = int(release_id)
        deadline = None
        waited_on = None  # the owner Event the deadline belongs to
        while True:
            with self._donor_cache_lock:
                cached = self._donor_cache.get(key)
                if cached is not None:
                    self._donor_cache.move_to_end(key)
                    return copy.deepcopy(cached)
                running = self._donor_inflight.get(key)
                if running is not None and running is not waited_on:
                    # A new owner (first wait, or another waiter took over from a stuck one) gets
                    # the full timeout: otherwise every waiter that timed out on the stuck owner
                    # would take over in turn and start its own lookup.
                    waited_on = running
                    deadline = time.monotonic() + self.DONOR_WAIT_TIMEOUT_S
                remaining = None if running is None else deadline - time.monotonic()
                if running is None or remaining <= 0:
                    # Nobody is looking up this release, or the running lookup is stuck (a hung
                    # network call): this caller becomes the owner.  Registering its own Event means
                    # later callers wait on this lookup instead of each waiting out the timeout.
                    own_event = threading.Event()
                    self._donor_inflight[key] = own_event
                    break
            # Another thread is already looking up this release: wait, then read its cached result
            # (or, if it failed and cached nothing, run our own lookup on the next pass).  Waiting
            # is in short slices so a result cached by someone else is picked up even if the
            # Event we hold never fires.
            running.wait(timeout=min(self.DONOR_WAIT_SLICE_S, remaining))
        try:
            return self._find_length_donors_uncached(key, max_fetches, want, on_progress)
        finally:
            with self._donor_cache_lock:
                # Only our own entry: a stuck owner we replaced may finish much later and must not
                # remove (or release the waiters of) the lookup that took over from it
                if self._donor_inflight.get(key) is own_event:
                    del self._donor_inflight[key]
            own_event.set()

    def _find_length_donors_uncached(self, key, max_fetches, want, on_progress) -> dict:
        try:
            release = self._load_release(key)
        except Exception as e:
            if getattr(e, "status_code", None) == 404:
                raise ReleaseNotFound(f"Release {key} not found") from e
            raise
        # Only tracks without a usable length can be filled; the rest keep their own.
        missing = [i for i, t in enumerate(release.tracks) if not t.duration_seconds]
        total = len(release.tracks)
        master_id = getattr(release, "master_id", None)
        if not master_id or total == 0 or not missing:
            report = {"donors": [], "checked": 0, "versions": None}
            self._remember_donor_report(key, report)
            return copy.deepcopy(report)

        def notify(checked, found):
            if on_progress:
                on_progress(checked, max_fetches, found)

        notify(0, 0)
        my_format = (release.format or "").strip().lower()
        my_year = self._year_of(release.year)

        def same_format(v: dict) -> bool:
            majors = v.get("major_formats") or []
            if isinstance(majors, str):
                majors = [majors]
            names = [str(m).strip().lower() for m in majors]
            if not names:
                names = [str(v.get("format") or "").split(",")[0].strip().lower()]
            return bool(my_format) and my_format in names

        def year_gap(v: dict) -> int:
            y = self._year_of(v.get("released") or v.get("year"))
            return abs(y - my_year) if (y and my_year) else 9999

        listed_versions, listed_total = self._master_versions(int(master_id))
        candidates = [v for v in listed_versions if v.get("id") is not None and int(v["id"]) != key]
        candidates.sort(key=lambda v: (not same_format(v), year_gap(v)))
        # The release is always one of its master's versions, listed or not (only some pages are
        # read), so the others are Discogs' total minus one
        other_versions = max(listed_total - 1, len(candidates)) if listed_total else len(candidates)

        targets = [t.title for t in release.tracks]
        missing_set = set(missing)
        donors = []
        fetches = 0
        examined = 0
        failed_fetches = 0
        for v in candidates:
            vid = int(v["id"])
            with self._release_cache_lock:
                is_cached = vid in self._release_cache
            if not is_cached:
                if fetches >= max_fetches:
                    continue
                fetches += 1
            try:
                donor = self._load_release(vid)
            except (requests.exceptions.ConnectionError, requests.exceptions.Timeout):
                # Discogs is unreachable or stalled: the other candidates would each wait out the
                # timeout too, so end the lookup (a 502, nothing cached) instead of skipping this one.
                raise
            except Exception as e:  # same per-candidate handling as get_release_by_id
                print(f"Failed to fetch release {vid}: {e}")
                donor = None
            if not is_cached:
                notify(fetches, len(donors))
            if donor is None:
                failed_fetches += 1
                continue
            examined += 1  # versions actually read; a failed fetch examined nothing
            matches = match_tracklists(targets, donor.tracks)
            lengths = {
                str(m.target_index): m.length
                for m in matches if m.length and m.target_index in missing_set
            }
            if not lengths:
                continue
            compared_indexes, disagree_indexes = [], []
            for m in matches:
                own_seconds = release.tracks[m.target_index].duration_seconds
                if not m.length or not own_seconds:
                    continue
                compared_indexes.append(m.target_index)
                allowed = max(self.DISAGREE_MIN_S, self.DISAGREE_FRACTION * own_seconds)
                if abs(parse_duration(m.length) - own_seconds) > allowed:
                    disagree_indexes.append(m.target_index)
            donors.append(
                {
                    "release_id": vid,
                    "label": v.get("label") or donor.label or "",
                    "year": self._year_of(v.get("released") or v.get("year"))
                    or self._year_of(donor.year) or "",
                    "country": v.get("country") or "",
                    "format": v.get("format") or donor.format or "",
                    "matched": len(lengths),
                    "missing": len(missing),
                    "lengths": lengths,
                    # Discogs position of every track named by `lengths`, `compared_indexes` or
                    # `disagree_indexes` (keyed by the server's index as a string): the client's
                    # tracklist may differ in shape (split parts), so it places each by position,
                    # never by index
                    "positions": {
                        str(index): release.tracks[index].position
                        for index in sorted({int(k) for k in lengths} | set(compared_indexes))
                    },
                    "compared": len(compared_indexes),
                    "disagree": len(disagree_indexes),
                    # Which tracks (indexes, keyed like `lengths`) were compared / disagreed: the UI
                    # recounts them for the chosen sides, the totals above cover the whole release
                    "compared_indexes": compared_indexes,
                    "disagree_indexes": disagree_indexes,
                    "_same": same_format(v),
                    "_gap": year_gap(v),
                }
            )
            if sum(1 for d in donors if d["matched"] == len(missing) and not d["disagree"]) >= want:
                break
            if not is_cached:
                notify(fetches, len(donors))

        if fetches and failed_fetches == fetches and not donors:
            # Every Discogs fetch failed: that is an outage, not "no pressing has the lengths"
            raise RuntimeError("Discogs could not be reached for any other pressing")

        donors.sort(key=lambda d: (bool(d["disagree"]), -d["matched"], not d["_same"], d["_gap"]))
        result = [{k: v for k, v in d.items() if not k.startswith("_")} for d in donors]
        notify(fetches, len(result))
        report = {"donors": result, "checked": examined, "versions": other_versions}
        if not failed_fetches:
            # An incomplete lookup (a fetch failed) is not remembered: a retry may find more
            self._remember_donor_report(key, report)
        return copy.deepcopy(report)

    def download_cover_art(self, url: str, output_path: Path, max_size=1400) -> bool:
        """
        Download and save cover art.

        Args:
            url: Image URL
            output_path: Where to save the image
            max_size: Maximum dimension for embedding (resize if larger)

        Returns:
            True if successful
        """
        try:
            headers = {"User-Agent": self.client.user_agent}
            response = requests.get(url, headers=headers, timeout=30)
            response.raise_for_status()

            img = Image.open(BytesIO(response.content))

            if img.mode not in ("RGB", "RGBA"):
                img = img.convert("RGB")

            img.save(output_path, "JPEG", quality=95)
            return True

        except Exception as e:
            print(f"Failed to download cover art: {e}")
            return False

    def prepare_cover_for_embedding(self, image_path: Path, max_size=1400) -> Optional[bytes]:
        """
        Prepare cover art for embedding in audio files.

        Args:
            image_path: Path to image file
            max_size: Maximum dimension

        Returns:
            Image bytes (JPEG), or None if error
        """
        try:
            img = Image.open(image_path)

            if img.mode != "RGB":
                img = img.convert("RGB")

            if max(img.size) > max_size:
                img.thumbnail((max_size, max_size), Image.Resampling.LANCZOS)

            buffer = BytesIO()
            img.save(buffer, "JPEG", quality=90)
            return buffer.getvalue()

        except Exception as e:
            print(f"Failed to prepare cover art: {e}")
            return None

    def tag_file(
        self,
        file_path: Path,
        track: "Track",
        release: DiscogsRelease,
        cover_data: Optional[bytes] = None,
        output_format: str = "flac",
        track_numbering: str = DEFAULT_TRACK_NUMBERING,
        split_works: Optional[List[str]] = None,
        prefix_part_titles: bool = True,
        comment: Optional[str] = None,
    ) -> bool:
        """
        Write metadata tags to an audio file.
        Dispatches to the correct tagger based on output format.

        Args:
            file_path: Path to audio file
            track: Track object with vinyl_number set
            release: DiscogsRelease object
            cover_data: Optional cover art bytes to embed
            output_format: One of 'flac', 'mp3', 'aiff'
            track_numbering: "sequential_disc_per_lp" or "vinyl"
            split_works: Positions of the index (umbrella) tracks the user split into
                parts; numbering and which tracks exist depend on them
            prefix_part_titles: Title split (index) track parts "Work: Movement"
                (True) or with the bare part title (False); WORK/TIT1 either way.
            comment: Comment tag text; None keeps the default ("Digitized from vinyl").

        Returns:
            True if successful
        """
        if output_format == "flac":
            return self._tag_flac(file_path, track, release, cover_data, track_numbering, split_works, prefix_part_titles, comment)
        elif output_format == "mp3":
            return self._tag_mp3(file_path, track, release, cover_data, track_numbering, split_works, prefix_part_titles, comment)
        elif output_format == "aiff":
            return self._tag_aiff(file_path, track, release, cover_data, track_numbering, split_works, prefix_part_titles, comment)
        else:
            print(f"Unsupported output format for tagging: {output_format}")
            return False

    @staticmethod
    def _part_title(umbrella_title: str, part_title: str, prefix: bool = True) -> str:
        """"Work: Movement" unless the part already starts with the work's title.

        ``prefix=False`` gives the bare part title (the work's title when the part has none).
        """
        if not prefix:
            return part_title or umbrella_title
        if not umbrella_title or part_title.lower().startswith(umbrella_title.lower()):
            return part_title or umbrella_title
        return f"{umbrella_title}: {part_title}" if part_title else umbrella_title

    def _find_discogs_track(self, track, release, split_works=None, prefix_part_titles=True):
        """Find the Discogs track matching a vinyl_number.

        ``split_works`` lists the positions of the umbrella (index) tracks the user split.
        A position inside a split umbrella's parts resolves to a DiscogsTrack for that part
        ("Work: Movement"; artist and credits are the umbrella's, ``work`` names the
        umbrella); the umbrella shares its first part's position, so that position is the
        part once the work is split and the whole work otherwise.
        """
        split = set(split_works or [])
        for dt in release.tracks:
            if dt.position not in split or not dt.splittable:
                continue
            for part in getattr(dt, "parts", None) or []:
                if part.get("position") == track.vinyl_number:
                    found = DiscogsTrack(
                        part["position"],
                        self._part_title(dt.title, part.get("title", ""), prefix_part_titles),
                        part.get("duration", ""),
                        artist=dt.artist,
                        artist_names=dt.artist_names,
                        credits=dt.credits,
                    )
                    found.work = dt.title
                    return found
        for dt in release.tracks:
            if dt.position == track.vinyl_number and not (dt.position in split and dt.splittable):
                return dt
        print(f"Warning: No Discogs track found for {track.vinyl_number}")
        return None

    @staticmethod
    def _disc_of(position: str) -> Optional[int]:
        """LP number of a vinyl position: A,B→1  C,D→2  E,F→3 …; None if unrecognised.

        A side is one letter, possibly repeated ("A1", "AA1"), so "CD1" or "DVD1" (a disc
        sold with the record) is no side C or D. No end anchor, so sub-track positions like
        "B6.1" or "B6.2" match too."""
        m = re.match(r'^([A-Z])\1*\d+', position or "")
        if not m:
            return None
        return (ord(m.group(1)) - ord('A') + 2) // 2

    @staticmethod
    def _release_positions(release, split_works) -> List[str]:
        """The release's positions in tracklist order, for numbering; each umbrella (index)
        track the user split counts as its parts, any other track as itself."""
        split = set(split_works or [])
        found = []
        for t in release.tracks:
            parts = [p["position"] for p in getattr(t, "parts", None) or [] if p.get("position")]
            found += parts if t.position in split and t.splittable else [t.position]
        return found

    @staticmethod
    def _sequential_disc_per_lp(vinyl_number: str, release_positions: List[str]):
        """Compute (disc_str, track_str) for the sequential_disc_per_lp scheme.

        Sides A+B share disc 1, C+D share disc 2, E+F share disc 3, etc.
        TRACKNUMBER is the sequential position across both sides of that LP
        (e.g. A1–A4 become 1–4, then B1–B3 continue as 5–7, all on disc 1).

        ``release_positions`` is the release's tracklist in order, not just the
        tracks being exported: a side exported on its own continues after side A,
        and a track left out leaves a gap.

        Returns (None, None) if the position doesn't match the expected pattern.
        """
        disc_num = MetadataHandler._disc_of(vinyl_number)
        if disc_num is None:
            return None, None
        disc_positions = [p for p in release_positions if MetadataHandler._disc_of(p) == disc_num]
        seq = next((i + 1 for i, p in enumerate(disc_positions) if p == vinyl_number), None)
        if seq is None:
            return None, None
        return str(disc_num), str(seq)

    def _build_tag_set(
        self,
        track: "Track",
        release: DiscogsRelease,
        cover_data: Optional[bytes],
        track_numbering: str = DEFAULT_TRACK_NUMBERING,
        split_works: Optional[List[str]] = None,
        prefix_part_titles: bool = True,
        comment: Optional[str] = None,
    ) -> Optional[TagSet]:
        """Compute the TagSet for one track.  Returns None if the Discogs
        track lookup fails — caller treats that as a tag-write failure."""
        discogs_track = self._find_discogs_track(track, release, split_works, prefix_part_titles)
        if discogs_track is None:
            return None

        track_total = disc_total = None
        if track_numbering == "sequential_disc_per_lp":
            # A split (index) track's parts are numbered as tracks of their own.
            positions = self._release_positions(release, split_works)
            disc_str, track_str = self._sequential_disc_per_lp(track.vinyl_number, positions)
            if disc_str is None:
                # Unrecognised position format — fall back to vinyl scheme
                disc_str, track_str = None, track.vinyl_number
            else:
                disc_num = int(disc_str)
                track_total = str(sum(self._disc_of(p) == disc_num for p in positions))
                # The highest LP the release reaches, so every file of a release agrees even
                # when Discogs skips side letters (A, B, E, F -> 3).
                release_discs = {self._disc_of(p) for p in positions} - {None}
                disc_total = str(max(release_discs | {disc_num}))
        else:
            disc_str, track_str = None, track.vinyl_number

        # Compilations: each track carries its own artist; the release artist
        # ("Various") is only the fallback and ALBUMARTIST says "Various Artists".
        various = getattr(release, "various_artists", False)
        artist = release.artist
        if various:
            artist = getattr(discogs_track, "artist", "")
            if not artist and not getattr(discogs_track, "custom", False):
                artist = release.artist

        classical = {}
        if any(str(genre).lower() == "classical" for genre in getattr(release, "genres", None) or []):
            classical = self._classical_tags(discogs_track, release, various)
            performer_names = classical.pop("performer_names")
            if performer_names:
                artist = ", ".join(performer_names)

        return TagSet(
            artist=artist,
            album=release.title,
            title=discogs_track.title,
            track_number=track_str,
            year=release.year,
            label=release.label or None,
            release_id=release.id,
            cover_data=cover_data,
            disc_number=disc_str,
            vinyl_position=track.vinyl_number if disc_str is not None else None,
            track_total=track_total,
            disc_total=disc_total,
            album_artist=VARIOUS_ARTISTS if various else release.artist,
            compilation=various,
            work=getattr(discogs_track, "work", None),
            comment=comment or DIGITIZED_COMMENT,
            **classical,
        )

    def _classical_tags(self, discogs_track, release, various: bool) -> dict:
        """Composer / conductor / ensemble / performers for one track of a classical
        release (see ``release_credits``); ``performer_names`` feeds ARTIST."""
        # (raw Discogs position, exported position) pairs: credit track ranges are written
        # against what Discogs shows ("1 - 3", "B1a to B1b"), not our A1/B1 labels. An
        # index track's movements map to the umbrella, so their credits reach it; when a
        # split part is tagged, each movement maps to its own position instead.
        positions = []
        for release_track in release.tracks:
            positions.append((getattr(release_track, "raw_position", release_track.position), release_track.position))
            owner = release_track.position if release_track is discogs_track else None
            positions += [
                (part["position"], owner or part["position"]) for part in getattr(release_track, "parts", None) or []
                if part.get("position") and part["position"] != release_track.position
            ]
        credits = credits_for_track(
            getattr(release, "credits", []), getattr(discogs_track, "credits", []),
            discogs_track.position, positions,
        )
        found = classify_credits(credits)
        # Every credit on the release: who a name is doesn't depend on which tracks it covers.
        all_credits = list(getattr(release, "credits", [])) + [
            credit for release_track in release.tracks for credit in getattr(release_track, "credits", [])
        ]
        # A compilation's track artist is as often the singer as the composer: no guess there.
        fallback_composer = "" if various else lone_artist_composer(getattr(release, "artist_names", ()), all_credits)
        performer_names = artist_from_credits(found)
        # Credits often name only part of the line up, so they replace ARTIST only when no
        # one would be lost from it; the composer isn't lost, ARTIST is for the performers.
        main_artists = getattr(discogs_track, "artist_names", ()) if various else getattr(release, "artist_names", ())
        accounted_for = {*performer_names, *classify_credits(all_credits).composers, fallback_composer}
        if not accounted_for.issuperset(main_artists):
            performer_names = []
        return {
            "composers": found.composers or ((fallback_composer,) if fallback_composer else ()),
            "conductors": found.conductors,
            "ensembles": found.ensembles,
            "performers": found.performers,
            "performer_names": performer_names,
        }

    def _apply_vorbis(self, audio: FLAC, tags: TagSet) -> None:
        """Write a TagSet to a FLAC file using Vorbis comments."""
        if tags.artist:
            audio["ARTIST"] = tags.artist
        if tags.album_artist:
            audio["ALBUMARTIST"] = tags.album_artist
        audio["ALBUM"] = tags.album
        audio["TITLE"] = tags.title
        audio["TRACKNUMBER"] = tags.track_number
        if tags.track_total:
            audio["TRACKTOTAL"] = tags.track_total
        if tags.disc_number is not None:
            audio["DISCNUMBER"] = tags.disc_number
        if tags.disc_total:
            audio["DISCTOTAL"] = tags.disc_total
        if tags.vinyl_position is not None:
            audio["VINYLPOSITION"] = tags.vinyl_position
        if tags.compilation:
            audio["COMPILATION"] = "1"
        if tags.composers:
            audio["COMPOSER"] = list(tags.composers)
        if tags.conductors:
            audio["CONDUCTOR"] = list(tags.conductors)
        if tags.ensembles:
            audio["ENSEMBLE"] = list(tags.ensembles)
        if tags.performers:
            audio["PERFORMER"] = [performer_text(name, role) for name, role in tags.performers]
        if tags.work:
            audio["WORK"] = tags.work
        if tags.year:
            audio["DATE"] = str(tags.year)
        if tags.label:
            audio["LABEL"] = tags.label
        audio["DISCOGS_RELEASE_ID"] = str(tags.release_id)
        audio["COMMENT"] = tags.comment
        if tags.cover_data:
            picture = Picture()
            picture.type = 3  # Front cover
            picture.mime = "image/jpeg"
            picture.desc = "Cover"
            picture.data = tags.cover_data
            audio.add_picture(picture)

    def _apply_id3(self, audio, tags: TagSet) -> None:
        """Write a TagSet to an ID3v2-tagged file (MP3 or AIFF)."""
        audio.tags["TIT2"] = TIT2(encoding=3, text=tags.title)
        if tags.artist:
            audio.tags["TPE1"] = TPE1(encoding=3, text=tags.artist)
        audio.tags["TALB"] = TALB(encoding=3, text=tags.album)
        if tags.album_artist:
            audio.tags["TPE2"] = TPE2(encoding=3, text=tags.album_artist)
        audio.tags["TRCK"] = TRCK(
            encoding=3,
            text=f"{tags.track_number}/{tags.track_total}" if tags.track_total else tags.track_number,
        )
        if tags.compilation:
            audio.tags["TCMP"] = TCMP(encoding=3, text="1")
        if tags.composers:
            audio.tags["TCOM"] = TCOM(encoding=3, text=list(tags.composers))
        if tags.conductors:
            audio.tags["TPE3"] = TPE3(encoding=3, text=list(tags.conductors))
        if tags.ensembles:
            audio.tags["TXXX:ENSEMBLE"] = TXXX(encoding=3, desc="ENSEMBLE", text=list(tags.ensembles))
        if tags.performers:
            audio.tags["TMCL"] = TMCL(
                encoding=3, people=[[role or "performer", name] for name, role in tags.performers],
            )
        if tags.disc_number is not None:
            audio.tags["TPOS"] = TPOS(
                encoding=3,
                text=f"{tags.disc_number}/{tags.disc_total}" if tags.disc_total else tags.disc_number,
            )
        if tags.vinyl_position is not None:
            audio.tags["TXXX:VINYLPOSITION"] = TXXX(
                encoding=3, desc="VINYLPOSITION", text=tags.vinyl_position,
            )
        if tags.work:
            audio.tags["TIT1"] = TIT1(encoding=3, text=tags.work)
        if tags.year:
            audio.tags["TDRC"] = TDRC(encoding=3, text=str(tags.year))
        if tags.label:
            audio.tags["TPUB"] = TPUB(encoding=3, text=tags.label)
        audio.tags["TXXX:DISCOGS_RELEASE_ID"] = TXXX(
            encoding=3, desc="DISCOGS_RELEASE_ID", text=str(tags.release_id),
        )
        audio.tags["COMM"] = COMM(
            encoding=3, lang="eng", desc="", text=tags.comment,
        )
        if tags.cover_data:
            audio.tags["APIC"] = APIC(
                encoding=3, mime="image/jpeg", type=3, desc="Cover", data=tags.cover_data,
            )

    @staticmethod
    def _comment_kwargs(comment: Optional[str]) -> dict:
        """``comment=`` only when set, so the default call to ``_build_tag_set`` stays unchanged
        (existing test doubles of it have a fixed positional signature)."""
        return {"comment": comment} if comment else {}

    def _tag_flac(
        self,
        file_path: Path,
        track: "Track",
        release: DiscogsRelease,
        cover_data: Optional[bytes] = None,
        track_numbering: str = DEFAULT_TRACK_NUMBERING,
        split_works: Optional[List[str]] = None,
        prefix_part_titles: bool = True,
        comment: Optional[str] = None,
    ) -> bool:
        tags = self._build_tag_set(
            track, release, cover_data, track_numbering, split_works, prefix_part_titles,
            **self._comment_kwargs(comment),
        )
        if tags is None:
            return False
        try:
            audio = FLAC(file_path)
            audio.clear_pictures()
            audio.delete()
            self._apply_vorbis(audio, tags)
            audio.save()
            return True
        except Exception as e:
            print(f"Failed to tag {file_path}: {e}")
            return False

    def _tag_id3_format(
        self,
        file_path: Path,
        track: "Track",
        release: DiscogsRelease,
        cover_data: Optional[bytes],
        open_audio,
        track_numbering: str = DEFAULT_TRACK_NUMBERING,
        split_works: Optional[List[str]] = None,
        prefix_part_titles: bool = True,
        comment: Optional[str] = None,
    ) -> bool:
        """Shared ID3 tagger used by ``_tag_mp3`` and ``_tag_aiff``.

        ``open_audio(path)`` returns the Mutagen wrapper instance; the
        only difference between the MP3 and AIFF paths.
        """
        tags = self._build_tag_set(
            track, release, cover_data, track_numbering, split_works, prefix_part_titles,
            **self._comment_kwargs(comment),
        )
        if tags is None:
            return False
        try:
            audio = open_audio(file_path)
            try:
                audio.add_tags()
            except Exception:
                pass  # Tags already exist
            self._apply_id3(audio, tags)
            audio.save()
            return True
        except Exception as e:
            print(f"Failed to tag {file_path}: {e}")
            return False

    def _tag_mp3(self, file_path, track, release, cover_data=None, track_numbering=DEFAULT_TRACK_NUMBERING,
                 split_works=None, prefix_part_titles=True, comment=None):
        return self._tag_id3_format(
            file_path, track, release, cover_data, lambda p: MP3(p, ID3=ID3), track_numbering,
            split_works, prefix_part_titles, comment,
        )

    def _tag_aiff(self, file_path, track, release, cover_data=None, track_numbering=DEFAULT_TRACK_NUMBERING,
                  split_works=None, prefix_part_titles=True, comment=None):
        return self._tag_id3_format(
            file_path, track, release, cover_data, AIFF, track_numbering, split_works, prefix_part_titles, comment,
        )

    def sanitize_filename(self, name: str) -> str:
        """Sanitize string for use in filename."""
        name = re.sub(r'[/\\:*?"<>|]', "-", name)
        name = name.strip(" .")
        name = re.sub(r"\s+", " ", name)
        return name

    def create_album_folder_name(self, release: DiscogsRelease) -> str:
        """Create folder name for album."""
        artist = self.sanitize_filename(release.artist)
        title = self.sanitize_filename(release.title)
        return f"{artist} - {title}"

    def create_track_filename(
        self, track: "Track", release: DiscogsRelease, output_format: str = "flac",
        split_works: Optional[List[str]] = None, prefix_part_titles: bool = True,
    ) -> str:
        """
        Create filename for track.

        Args:
            track: Track object with vinyl_number set
            release: DiscogsRelease object
            output_format: One of 'flac', 'mp3', 'aiff'

        Returns:
            Filename (e.g., "A1-Groove La Chord.flac")
        """
        from audio_processor import OUTPUT_FORMATS

        format_config = OUTPUT_FORMATS.get(output_format, OUTPUT_FORMATS["flac"])
        ext = format_config["extension"]

        discogs_track = self._find_discogs_track(track, release, split_works, prefix_part_titles)
        if not discogs_track:
            return f"{track.vinyl_number}-Unknown{ext}"

        title = self.sanitize_filename(discogs_track.title)
        return f"{track.vinyl_number}-{title}{ext}"
