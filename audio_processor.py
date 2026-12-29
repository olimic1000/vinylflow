"""
VinylFlow - Audio Processing Module

Handles silence detection, track splitting, and audio format conversion.
Uses FFmpeg for audio analysis and format conversion.
Supports FLAC, MP3, and AIFF output formats.
"""

import os
import re
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import List, Tuple, Optional

# Track Boundary calculation lives in its own pure module.  Re-export Track
# so existing callers that do ``from audio_processor import Track`` keep
# working — the dependency arrow stays one-way (audio_processor ->
# track_boundaries, no import cycle).
from track_boundaries import (
    Track,
    boundaries_for_track_count,
    boundaries_from_gaps,
    envelope_from_pcm,
    gaps_from_envelope,
    parse_silence_log,
    refine_cuts,
)

# Energy envelope: one mono decode at a low sample rate, RMS per 10 ms frame.
ENVELOPE_SAMPLE_RATE = 8000
ENVELOPE_FRAME_S = 0.01


def _ffmpeg() -> str:
    """Return the ffmpeg executable to use.

    In a bundled (PyInstaller) build the launcher sets VINYLFLOW_FFMPEG_PATH
    to the absolute path of the bundled binary.  Fall back to bare 'ffmpeg'
    so plain source-code runs still work.
    """
    return os.environ.get("VINYLFLOW_FFMPEG_PATH") or "ffmpeg"


def run_ffmpeg(args: list, *, text: bool = True, **kwargs) -> subprocess.CompletedProcess:
    """Run ffmpeg with the bundled binary path + correct text-mode defaults.

    All ffmpeg invocations across the project must go through this seam,
    not call ``subprocess.run(["ffmpeg", ...])`` directly — bundled
    builds depend on ``VINYLFLOW_FFMPEG_PATH`` and Windows requires
    utf-8/replace decoding so non-ASCII filenames don't crash the
    subprocess module.

    ``text=True`` (default) captures stdout/stderr as utf-8 strings with
    error replacement — correct for parsing ffmpeg's stderr (silence
    detection, duration probing).  Pass ``text=False`` when you need
    raw bytes (e.g. piping PCM through stdout for waveform peaks).

    All other ``subprocess.run`` kwargs flow through unchanged.
    """
    cmd = [_ffmpeg(), *args]
    if text:
        kwargs.setdefault("encoding", "utf-8")
        kwargs.setdefault("errors", "replace")
    return subprocess.run(cmd, **kwargs)


_DURATION_HEADER_RE = re.compile(r"Duration: (\d{2}):(\d{2}):(\d{2}\.\d{2})")


def parse_duration_header(ffmpeg_stderr: str) -> Optional[float]:
    """Parse total duration in seconds from ffmpeg's stderr header, or None."""
    match = _DURATION_HEADER_RE.search(ffmpeg_stderr or "")
    if not match:
        return None
    hours, minutes, seconds = match.groups()
    return int(hours) * 3600 + int(minutes) * 60 + float(seconds)


_STREAM_AUDIO_RE = re.compile(r"Stream #\S+.*?Audio:\s*([^\n]*)")
# The endianness suffix is absent for 8-bit codecs (``pcm_u8``, ``pcm_s8``).
_PCM_CODEC_RE = re.compile(r"\bpcm_([suf])(\d+)(?:le|be)?\b")
_BIT_ANNOTATION_RE = re.compile(r"\((\d+) bit\)")


_CHANNELS_RE = re.compile(r"Audio:.*?,\s*\d+ Hz,\s*([^,\n]+)")


def parse_channels(ffmpeg_stderr: str) -> Optional[int]:
    """Channel count of the first audio stream from ffmpeg's header dump
    (``mono``, ``stereo``, ``3 channels``; named surround layouts count as 3)."""
    m = _CHANNELS_RE.search(ffmpeg_stderr or "")
    if not m:
        return None
    word = m.group(1).strip()
    if word == "mono":
        return 1
    if word == "stereo":
        return 2
    n = re.match(r"(\d+) channels", word)
    if n:
        return int(n.group(1))
    return 3 if word else None


def parse_source_bit_depth(ffmpeg_stderr: str) -> Optional[int]:
    """Parse the first audio stream's bit depth from ffmpeg's stderr header.

    Reads an explicit ``(24 bit)`` annotation first (ffmpeg uses it for 24-bit
    audio held in 32-bit words), then the ``pcm_*`` codec name; float counts as
    32.  Returns None if the stream line can't be parsed.
    """
    match = _STREAM_AUDIO_RE.search(ffmpeg_stderr or "")
    if not match:
        return None
    line = match.group(1)
    annotation = _BIT_ANNOTATION_RE.search(line)
    if annotation:
        return int(annotation.group(1))
    codec = _PCM_CODEC_RE.search(line)
    if codec:
        return 32 if codec.group(1) == "f" else int(codec.group(2))
    return None


_SAMPLE_RATE_RE = re.compile(r"Audio:.*?,\s*(\d+) Hz")


def parse_sample_rate(ffmpeg_stderr: str) -> Optional[int]:
    """Sample rate of the first audio stream from ffmpeg's header dump."""
    match = _SAMPLE_RATE_RE.search(ffmpeg_stderr or "")
    return int(match.group(1)) if match else None


# Filtered cuts are decoded with this much extra audio on each side so the
# filters' start-up transients (highpass settling, adeclick's first window) land
# outside the part that is kept.
FILTER_PAD_S = 1.0


def padded_window(
    start: float,
    end: float,
    total_duration: float,
    sample_rate: int,
    pad_s: float = FILTER_PAD_S,
) -> Tuple[float, float, int, int]:
    """Plan a padded read of ``[start, end]``.

    Returns ``(seek_s, read_dur_s, trim_start_sample, trim_end_sample)``: read
    ``read_dur_s`` seconds from ``seek_s`` (``max(0, start-pad)`` to
    ``min(total, end+pad)``), filter, then keep samples
    ``[trim_start_sample, trim_end_sample)`` of the read.  The read start is
    snapped to a whole sample, so the kept length is exactly
    ``round(end*sr) - round(start*sr)`` and sample-aligned with an unpadded cut.
    """
    s0 = int(round(start * sample_rate))
    s1 = int(round(end * sample_rate))
    r0 = max(0, s0 - int(round(pad_s * sample_rate)))
    seek_s = r0 / sample_rate
    read_end = min(float(total_duration), end + pad_s)
    read_dur = max(read_end - seek_s, 0.0)
    return seek_s, read_dur, s0 - r0, s1 - r0


def trim_filter(trim_start: int, trim_end: int) -> str:
    """Keep samples ``[trim_start, trim_end)`` and restart timestamps at 0."""
    return f"atrim=start_sample={trim_start}:end_sample={trim_end},asetpts=PTS-STARTPTS"


def seek_args(seek_s: float, read_dur: float) -> List[str]:
    return ["-ss", f"{seek_s:.9f}", "-t", f"{read_dur:.9f}"]


# --- Export filter chain -----------------------------------------------------

# highpass=f=15: removes inaudible turntable motor rumble (below 15 Hz) without touching bass.
RUMBLE_FILTER = "highpass=f=15"

# Click & pop removal strengths -> adeclick settings. Chosen by measurement
# (tests/test_declick_strength.py: synthetic music + hiss + drum-like transients +
# 120 known clicks, 0.03-0.6 amplitude). Findings: the burst-fusion parameter ``b``
# and the AR window ``w`` (ms) drive transient damage far more than ``t``; a short
# window (w=30) keeps drum hits intact while a lower threshold ``t`` finds fainter
# clicks, but t<=1.2 becomes ~20x slower (false positives), so Strong stops at 1.5.
# Numbers at 44.1 kHz (they hold up to 48 kHz):
#   light  (t=2.5, b=3, w=30)       ~88% removed, damage 0.020
#   medium (t=1.8, b=3, w=30)       ~96% removed, damage 0.043, about as fast as light
#   strong (t=1.5, b=3, w=30)       ~98% removed, damage 0.063, a few times slower than light (content-dependent)
# Above 48 kHz this breaks down (96 kHz, same signal): medium 0.94 removed / damage
# 0.166 and strong 0.93 / 0.247 (both over the 0.15 bound, strong no better than
# medium); on a real record upsampled to 96 kHz medium takes ~0.18 s and strong ~3.9 s
# per second of audio (Light ~0.05 s).  So above DECLICK_MAX_RATE_FOR_STRONGER_HZ Medium and
# Strong run as Light (``effective_declick``); Light at 96 kHz measures 0.85 / 0.056.
# LEGACY_LIGHT (documentation only, not used): the original Clean Up setting was
# "adeclick=t=3:b=3" (86% removed, damage 0.073).  It removed fewer clicks *and*
# damaged transients more than medium, so Light was retuned to a shorter AR window:
#   candidate            removed  damage
#   t=3:b=3 (old)         0.858   0.073
#   t=3:b=3:w=30          0.850   0.012
#   t=3:b=2:w=30          0.758   0.007
#   t=3:b=3:w=40          0.858   0.032
#   t=2.5:b=3:w=30        0.883   0.020   <- chosen
#   t=2.2:b=3:w=30        0.908   0.028
# Exports made with "light" therefore sound slightly different from before.
DECLICK_PRESETS = {
    "light": "adeclick=t=2.5:b=3:w=30",
    "medium": "adeclick=t=1.8:b=3:w=30",
    "strong": "adeclick=t=1.5:b=3:w=30",
}
DECLICK_LEVELS = ("off",) + tuple(DECLICK_PRESETS)

# Sample rate above which Medium and Strong click removal fall back to Light.
DECLICK_MAX_RATE_FOR_STRONGER_HZ = 48000


def effective_declick(declick: str, sample_rate: Optional[int]) -> str:
    """The click-removal strength that actually runs for a source at ``sample_rate``.

    Medium/Strong become Light above 48 kHz: there they run several times slower (Strong
    up to ~4x real time) and damage transients more than at 44.1 kHz (measurements above
    ``DECLICK_PRESETS``).
    An unknown rate leaves the choice unchanged.
    """
    if declick in ("medium", "strong") and sample_rate and sample_rate > DECLICK_MAX_RATE_FOR_STRONGER_HZ:
        return "light"
    return declick


# ffmpeg time allowed for one track extraction, a guard against a hung ffmpeg: never under
# the floor, else four seconds per second of audio, scaled up for rates above 48 kHz (the
# filters cost more per second). Generous on purpose: Strong on noisy 48 kHz material took
# ~0.25 s per second of audio on a fast machine, and a NAS CPU can be several times slower.
EXTRACT_TIMEOUT_MIN_S = 600
EXTRACT_TIMEOUT_PER_AUDIO_S = 4.0
EXTRACT_TIMEOUT_BASE_RATE_HZ = 48000
# Loudness measurements never get less than this (a whole album in one ffmpeg pass).
MEASURE_TIMEOUT_MIN_S = 1800


def extract_timeout_s(duration_s: float, sample_rate: Optional[int]) -> float:
    """Timeout in seconds for extracting ``duration_s`` of audio at ``sample_rate``."""
    rate_factor = max(1.0, sample_rate / EXTRACT_TIMEOUT_BASE_RATE_HZ) if sample_rate else 1.0
    return max(EXTRACT_TIMEOUT_MIN_S, duration_s * EXTRACT_TIMEOUT_PER_AUDIO_S * rate_factor)

# Legacy ``restoration_level`` 1 (rumble + clicks) -> (rumble, declick).
LEGACY_RESTORE = (True, "light")

# Output depth setting: "source" keeps a 16-bit recording at 16 bits, "24" always writes 24.
BIT_DEPTH_SETTINGS = ("source", "24")

# Processed audio runs in double precision (planar), so filters never round to 16 bits.
PROCESSING_FORMAT = "aformat=sample_fmts=dblp"

DITHER_TO_16 = "aresample=osf=s16:dither_method=triangular"

# --- Mains-hum notch ---------------------------------------------------------
# Narrow ``bandreject`` notches (2nd-order biquads) at the fundamental and its first
# harmonics.  Chosen by measurement (tests/hum_measure.py, tests/test_hum_filter.py):
# synthetic music with a bass line sitting 1-3 % off the harmonics + kicks, and hum of
# 7 harmonics at -45..-55 dBFS.  Q trades depth under mains drift against bass damage:
#
#   Q    min cut @0.1 %   @0.2 %   @0.3 % drift     bass-line damage   ghost >400 Hz
#   12   32 dB            26 dB    23 dB             -5.8 dB            -16 dB
#   20   28 dB            22 dB    18 dB             -8.1 dB            -21 dB   <- chosen
#   30   24 dB            18 dB    15 dB             -10.1 dB           -24 dB
#   50   20 dB            14 dB    11 dB             -12.9 dB           -29 dB
#
# Q=20 keeps >= 20 dB for +-0.2 % mains drift (exact-frequency hum: >100 dB).  Six harmonics
# (60 -> 360 Hz, 50 -> 300 Hz): above that the hum is negligible and every extra notch only
# adds bass damage.  Alternatives measured and rejected: a squared band-pass subtracted
# stage by stage leaks less phase "ghost" above 400 Hz but lifts the whole 100-400 Hz range
# by +1..2.5 dB; ``firequalizer`` cannot resolve a 3 Hz notch (max ~13k taps).
HUM_FREQS = (50, 60)
HUM_NOTCH_Q = 20
HUM_HARMONICS = 6


def hum_filter(freq: int, q: float = HUM_NOTCH_Q, harmonics: int = HUM_HARMONICS) -> str:
    """``bandreject`` cascade removing ``freq`` Hz mains hum and its harmonics.

    Starts with the double-precision conversion so it is also correct standalone: with the
    s16 samples of a 16-bit source the narrow biquads would otherwise round after every
    stage (measured: ~25 dB instead of >100 dB at 96 kHz).  The export chain strips that
    prefix when it joins the notch, because it already starts with one."""
    if freq not in HUM_FREQS:
        raise ValueError(f"hum frequency must be 50 or 60 Hz, got {freq!r}")
    notches = ",".join(
        f"bandreject=f={freq * k}:width_type=q:w={q:g}" for k in range(1, harmonics + 1)
    )
    return f"{PROCESSING_FORMAT},{notches}"


def target_bit_depth(setting: str, source_depth: Optional[int]) -> int:
    """Resolve the ``bit_depth`` setting ("source" | "24") to 16 or 24.

    Only a source known to be 16 bits or fewer exports at 16; an unknown depth
    exports at 24 so a 24-bit source can never be truncated.
    """
    if setting == "24":
        return 24
    return 16 if source_depth is not None and source_depth <= 16 else 24


def split_export_filters(
    rumble: bool,
    declick: str = "off",
    *,
    gain_db: Optional[float] = None,
    dither_to_16: bool = False,
    hum: int = 0,
) -> Optional[Tuple[str, Optional[str]]]:
    """``(main_chain, dither)`` pieces of the export chain, or None when there is
    no processing.  ``main_chain`` is a double-precision conversion, then rumble ->
    hum notch -> declick -> a pure ``volume`` when ``gain_db`` is given (album gain); ``dither``
    is the trailing 16-bit conversion (None unless ``dither_to_16``).  Kept apart so padded cuts
    can trim between the two.  ``hum`` is the mains frequency (50/60) or 0/None for off.
    Everything after ``declick`` is keyword-only: a dither flag read as a gain would be silent.

    The ``aformat`` comes first because ``highpass`` accepts 16-bit integer samples: with
    rumble alone ffmpeg would stay in s16, making the dither a plain repack and leaving
    the low 8 bits of a 24-bit export empty (``adeclick`` already forces doubles)."""
    filters = [RUMBLE_FILTER] if rumble else []
    if hum:
        filters.append(hum_filter(hum).removeprefix(PROCESSING_FORMAT + ","))  # the chain gets one, up front
    if declick and declick != "off":
        if declick not in DECLICK_PRESETS:
            raise ValueError(f"unknown declick strength: {declick!r}")
        filters.append(DECLICK_PRESETS[declick])
    if gain_db is not None:
        filters.append(f"volume={gain_db:.3f}dB")
    if not filters:
        return None
    filters.insert(0, PROCESSING_FORMAT)
    return ",".join(filters), (DITHER_TO_16 if dither_to_16 else None)


def build_export_filters(
    rumble: bool,
    declick: str = "off",
    *,
    gain_db: Optional[float] = None,
    dither_to_16: bool = False,
    hum: int = 0,
) -> Optional[str]:
    """Build the ffmpeg ``-af`` chain used for export.

    Order: double-precision conversion -> rumble filter -> mains-hum notch (``hum`` = 50|60)
    -> click/pop removal (``declick`` = off|light|medium|strong) -> a pure ``volume=<gain>dB``
    when ``gain_db`` is given (album gain).
    When processing runs and ``dither_to_16`` is set, the chain ends with a
    triangular-dithered 16-bit conversion.  Returns None when there is no
    processing (the chain is never just a dither, so unprocessed 16->16 stays
    bit-exact).  Shared by export and album-gain measurement so the filter strings
    live in one place.  No loudnorm: it levelled every track to the same loudness and
    resampled the output to 192 kHz.
    """
    parts = split_export_filters(rumble, declick, gain_db=gain_db, dither_to_16=dither_to_16, hum=hum)
    if parts is None:
        return None
    main, dither = parts
    return f"{main},{dither}" if dither else main


# --- Loudness measurement (EBU R128 via ffmpeg ebur128=peak=true) -------------

ALBUM_TARGET_LUFS = -14.0
ALBUM_PEAK_CEILING_DBTP = -1.0
REPLAYGAIN_REFERENCE_LUFS = -18.0

# ebur128 reports -70.0 LUFS (its absolute gate floor) for silence.
_SILENCE_FLOOR_LUFS = -69.9

_EBUR_I_RE = re.compile(r"^\s*I:\s*(-?inf|-?\d+(?:\.\d+)?)\s*LUFS", re.MULTILINE)
_EBUR_PEAK_RE = re.compile(r"^\s*Peak:\s*(-?inf|-?\d+(?:\.\d+)?)\s*dBFS", re.MULTILINE)


@dataclass(frozen=True)
class Loudness:
    """Integrated loudness (LUFS) and true peak (dBTP) of some audio."""

    integrated: float
    true_peak: float


def parse_ebur128_summary(ffmpeg_stderr: str) -> Optional[Loudness]:
    """Parse the ``Summary:`` block printed by ``ebur128=peak=true``.

    Only the text after the last ``Summary:`` is read, so the per-frame
    log lines (which also contain ``I:``) are ignored.  Returns None when
    there is no summary, or when the audio was silent (I at the -70 LUFS
    floor, or an -inf value) so callers never compute a gain from nothing.
    """
    text = ffmpeg_stderr or ""
    idx = text.rfind("Summary:")
    if idx < 0:
        return None
    summary = text[idx:]
    i_match = _EBUR_I_RE.search(summary)
    p_match = _EBUR_PEAK_RE.search(summary)
    if not i_match or not p_match:
        return None
    integrated = float(i_match.group(1))
    peak = float(p_match.group(1))
    if integrated != integrated or peak != peak:
        return None
    if integrated <= _SILENCE_FLOOR_LUFS or integrated in (float("inf"), float("-inf")):
        return None
    if peak in (float("inf"), float("-inf")):
        return None
    return Loudness(integrated=integrated, true_peak=peak)


def album_gain_db(
    loudness: Optional[Loudness],
    target: float = ALBUM_TARGET_LUFS,
    peak_ceiling: float = ALBUM_PEAK_CEILING_DBTP,
) -> Optional[float]:
    """Single gain (dB) taking the album to ``target`` LUFS without pushing
    the true peak above ``peak_ceiling`` dBTP.  May be negative.  None (no gain
    change) when nothing measurable, e.g. silence."""
    if loudness is None:
        return None
    return min(target - loudness.integrated, peak_ceiling - loudness.true_peak)


def replaygain_gain_db(loudness: Loudness) -> float:
    """ReplayGain 2.0 gain: -18 LUFS reference minus integrated loudness."""
    return REPLAYGAIN_REFERENCE_LUFS - loudness.integrated


def format_replaygain_gain(gain_db: float) -> str:
    """e.g. ``-3.20 dB`` / ``+1.05 dB``."""
    return "%+.2f dB" % gain_db


def format_replaygain_peak(true_peak_dbtp: float) -> str:
    """Linear peak (1.0 = full scale) from a dBTP value, 6 decimals."""
    return "%.6f" % (10 ** (true_peak_dbtp / 20.0))


# Supported input formats
SUPPORTED_INPUT_EXTENSIONS = {".wav", ".aiff", ".aif"}

# Output format configurations: codec flags for FFmpeg + file extension
OUTPUT_FORMATS = {
    "flac": {
        "extension": ".flac",
        "codec_args": ["-c:a", "flac"],
        "label": "FLAC (Lossless)",
    },
    "mp3": {
        "extension": ".mp3",
        "codec_args": ["-c:a", "libmp3lame", "-b:a", "320k"],
        "label": "MP3 (320kbps)",
    },
    "aiff": {
        "extension": ".aiff",
        "codec_args": [],  # the codec is pcm_s16be or pcm_s24be by depth, see depth_codec_args
        "label": "AIFF (Lossless)",
    },
}


def depth_codec_args(output_format: str, bit_depth: int) -> List[str]:
    """Extra codec args pinning the output sample depth (FLAC/AIFF only)."""
    if output_format == "flac":
        if bit_depth == 24:
            return ["-sample_fmt", "s32", "-bits_per_raw_sample", "24"]
        return ["-sample_fmt", "s16"]
    if output_format == "aiff":
        return ["-c:a", "pcm_s24be" if bit_depth == 24 else "pcm_s16be"]
    return []


class AudioProcessor:
    """Handles audio processing operations."""

    def __init__(
        self,
        silence_threshold=-40,
        min_silence_duration=1.5,
        min_track_length=30,
        flac_compression=8,
    ):
        """
        Initialize audio processor.

        Args:
            silence_threshold: Silence threshold in dB (negative)
            min_silence_duration: Minimum silence duration in seconds
            min_track_length: Minimum track length in seconds
            flac_compression: FLAC compression level (0-8)
        """
        self.silence_threshold = silence_threshold
        self.min_silence_duration = min_silence_duration
        self.min_track_length = min_track_length
        self.flac_compression = flac_compression
        # (path, mtime_ns, size) -> (duration, sample rate)
        self._probe_cache = {}

    def probe_info(self, file_path: Path) -> Tuple[Optional[float], Optional[int]]:
        """(duration seconds, sample rate Hz), cached per source file."""
        try:
            st = Path(file_path).stat()
            key = (str(file_path), st.st_mtime_ns, st.st_size)
        except OSError:
            key = None
        if key is not None and key in self._probe_cache:
            return self._probe_cache[key]
        try:
            result = run_ffmpeg(["-i", str(file_path)], capture_output=True, timeout=30)
            info = (parse_duration_header(result.stderr), parse_sample_rate(result.stderr))
        except Exception as e:
            print(f"Error probing audio: {e}")
            return None, None
        if key is not None and info[0] is not None and info[1]:
            self._probe_cache[key] = info
        return info

    def effective_declick_for(self, file_path: Path, declick: Optional[str]) -> Optional[str]:
        """``effective_declick`` for the sample rate of ``file_path`` (cached header read).

        "off" and None pass through without probing."""
        if not declick or declick == "off":
            return declick
        _, rate = self.probe_info(file_path)
        return effective_declick(declick, rate)

    def padded_cut(self, file_path: Path, start: float, end: float):
        """``padded_window`` for a cut of ``file_path`` or None if the source
        can't be probed (callers then fall back to an unpadded cut)."""
        duration, rate = self.probe_info(file_path)
        if not duration or not rate:
            return None
        return padded_window(start, end, duration, rate)

    def get_audio_duration(self, file_path: Path) -> Optional[float]:
        """
        Get total duration of audio file in seconds.

        Args:
            file_path: Path to audio file

        Returns:
            Duration in seconds, or None if error
        """
        try:
            # No output target: ffmpeg prints the Duration header and exits
            # nonzero without decoding the file, so this is O(1) in file size.
            result = run_ffmpeg(
                ["-i", str(file_path)],
                capture_output=True,
                timeout=30,
            )

            return parse_duration_header(result.stderr)
        except Exception as e:
            print(f"Error getting audio duration: {e}")
            return None

    def get_source_bit_depth(self, file_path: Path) -> Optional[int]:
        """Bit depth of the source's first audio stream, or None if unknown."""
        try:
            result = run_ffmpeg(["-i", str(file_path)], capture_output=True, timeout=30)
            return parse_source_bit_depth(result.stderr)
        except Exception as e:
            print(f"Error getting source bit depth: {e}")
            return None

    def detect_silence(self, file_path: Path, verbose=False) -> List[Track]:
        """
        Detect silence in audio file and return track boundaries.

        Args:
            file_path: Path to audio file
            verbose: Print detailed output

        Returns:
            List of Track objects
        """
        if verbose:
            print(f"Detecting silence in: {file_path.name}")
            print(
                f"Threshold: {self.silence_threshold}dB, Min duration: {self.min_silence_duration}s"
            )

        try:
            gaps, total_duration = self._scan_gaps(
                file_path, self.silence_threshold, self.min_silence_duration
            )

            tracks = boundaries_from_gaps(gaps, total_duration, self.min_track_length)

            if verbose:
                print(f"\nDetected {len(tracks)} tracks:")
                for track in tracks:
                    print(f"  {track}")

            return tracks

        except subprocess.TimeoutExpired:
            raise RuntimeError("Silence detection timed out (>5 minutes)")
        except Exception as e:
            raise RuntimeError(f"Silence detection failed: {e}")

    def _scan_gaps(self, file_path: Path, threshold: float, min_duration: float):
        """Run one ffmpeg silencedetect pass and return (gaps, total_duration).

        Owns the ffmpeg subprocess; parsing Gaps and computing Track
        Boundaries stay in the pure ``track_boundaries`` module.
        """
        args = [
            "-i",
            str(file_path),
            "-af",
            f"silencedetect=noise={threshold}dB:duration={min_duration}",
            "-f",
            "null",
            "-",
        ]

        result = run_ffmpeg(args, capture_output=True, timeout=300)

        gaps = parse_silence_log(result.stderr)

        # The silencedetect run's stderr already contains the Duration
        # header, so avoid a second ffmpeg probe of the same file.
        total_duration = parse_duration_header(result.stderr)
        if total_duration is None:
            total_duration = self.get_audio_duration(file_path)
        if total_duration is None:
            raise ValueError("Could not determine audio duration")

        return gaps, total_duration

    # Smart Rescan scan ladder, run over the cached envelope (no decode per
    # pass).  The first pass is permissive enough (-30dB, 0.3s) to surface
    # nearly every real inter-track gap as a candidate; picking the right
    # ones happens in boundaries_for_track_count.  Later passes escalate for
    # very noisy records whose surface noise sits above the previous
    # threshold.
    SMART_RESCAN_LADDER = [(-30.0, 0.3), (-25.0, 0.25), (-20.0, 0.2)]

    # Frames per bounded block when reducing the spooled decode (peaks bins
    # and envelope frames alike): ~80k samples, about 160 KB of PCM.
    DECODE_BLOCK_FRAMES = 1000

    def compute_envelope_and_peaks(self, file_path: Path, block_frames: int = None):
        """Decode ``file_path`` once; return ``(envelope_db, peaks_dict)``.

        One mono, 8 kHz, s16le decode is spooled to a temporary file (never
        held in memory) and reduced in blocks of ``block_frames`` frames to
        both arrays, so a full-album recording costs one decode and bounded RAM.

        * Envelope: per-frame RMS dBFS (10 ms frames, ``ENVELOPE_FRAME_S``),
          exactly ``envelope_from_pcm`` on the whole signal: whole frames
          only, a trailing partial frame is dropped, float32.  Every silence
          question (gaps, music span) is answered in memory from it.
        * Peaks: max |sample| per equal-width bin, one bin per started 10 ms
          frame.  Keeps 10 ms transient timing at any album length; bin edges
          spread the partial tail across all bins so WaveSurfer's even
          spacing stays true to the source times.
        """
        import numpy as np

        block_frames = block_frames or self.DECODE_BLOCK_FRAMES
        frame_samples = int(ENVELOPE_SAMPLE_RATE * ENVELOPE_FRAME_S)
        peaks = []
        envelope_blocks = []
        with tempfile.TemporaryFile() as pcm:
            run_ffmpeg(
                ["-v", "error", "-i", str(file_path), "-f", "s16le", "-acodec", "pcm_s16le",
                 "-ac", "1", "-ar", str(ENVELOPE_SAMPLE_RATE), "-"],
                text=False, stdout=pcm, stderr=subprocess.PIPE, check=True,
            )
            pcm.flush()   # buffered writes by a caller-side fake would not show in the size yet
            sample_count = os.fstat(pcm.fileno()).st_size // 2
            peak_count = (sample_count + frame_samples - 1) // frame_samples
            for first in range(0, peak_count, block_frames):
                last = min(first + block_frames, peak_count)
                # Bin edges are not frame-aligned (the tail is spread), so the
                # peaks block reads its own sample range.
                edges = np.arange(first, last + 1, dtype=np.int64) * sample_count // peak_count
                pcm.seek(int(edges[0]) * 2)
                block = pcm.read(int(edges[-1] - edges[0]) * 2)
                # Promote before abs: abs(-32768) overflows in int16.
                samples = np.frombuffer(block, dtype="<i2").astype(np.int32)
                values = np.maximum.reduceat(np.abs(samples), edges[:-1] - edges[0]) / 32768.0
                peaks.extend(np.round(values, 6).tolist())
            # Envelope: whole frames only, read in frame-aligned blocks.  Frames
            # are independent, so blockwise equals one pass over everything.
            whole_frames = sample_count // frame_samples
            pcm.seek(0)
            for first in range(0, whole_frames, block_frames):
                frames_here = min(block_frames, whole_frames - first)
                block = pcm.read(frames_here * frame_samples * 2)
                envelope_blocks.append(
                    envelope_from_pcm(np.frombuffer(block, dtype="<i2"), frame_samples)
                )
        envelope = (np.concatenate(envelope_blocks) if envelope_blocks
                    else np.empty(0, dtype=np.float32))
        peaks_dict = {"peaks": peaks or [0.0], "length": len(peaks) or 1,
                      "duration": sample_count / ENVELOPE_SAMPLE_RATE}
        return envelope, peaks_dict

    def compute_envelope(self, file_path: Path):
        """Per-frame RMS dBFS envelope of ``file_path`` (see
        ``compute_envelope_and_peaks``, which this wraps)."""
        return self.compute_envelope_and_peaks(file_path)[0]

    def compute_waveform_peaks(self, file_path: Path) -> dict:
        """Waveform peaks of ``file_path`` (see ``compute_envelope_and_peaks``)."""
        return self.compute_envelope_and_peaks(file_path)[1]

    def refine_tracks(self, db, tracks):
        """Widen envelope-derived tracks over audio still above the user's
        silence threshold, so quiet fades aren't clipped by permissive
        detection thresholds."""
        return refine_cuts(db, ENVELOPE_FRAME_S, tracks, self.silence_threshold)

    def tracks_for_count_from_envelope(self, db, target_count: int):
        """Smart Rescan over a cached envelope: find the split that yields
        exactly ``target_count`` tracks.

        Tries each ``SMART_RESCAN_LADDER`` rung (threshold, min gap) in turn
        and stops at the first whose track count matches.  Returns
        ``(tracks, scan_info)``: ``scan_info`` holds that rung's
        ``silence_threshold`` and ``min_silence_duration`` and ``matched``;
        when no rung matches, the closest result across all rungs is returned
        with ``matched`` False.  Tracks are widened by ``refine_tracks``.
        """
        total_duration = len(db) * ENVELOPE_FRAME_S
        best_tracks = None
        best_info = None

        for threshold, min_duration in self.SMART_RESCAN_LADDER:
            gaps = gaps_from_envelope(db, ENVELOPE_FRAME_S, threshold, min_duration)
            tracks = boundaries_for_track_count(
                gaps, total_duration, self.min_track_length, target_count
            )
            info = {
                "silence_threshold": threshold,
                "min_silence_duration": min_duration,
                "matched": len(tracks) == target_count,
            }
            if info["matched"]:
                return self.refine_tracks(db, tracks), info
            if best_tracks is None or abs(len(tracks) - target_count) < abs(
                len(best_tracks) - target_count
            ):
                best_tracks, best_info = tracks, info

        return self.refine_tracks(db, best_tracks), best_info

    # --- Loudness measurement ---------------------------------------------

    def _measure(self, args: list, timeout: float = MEASURE_TIMEOUT_MIN_S) -> Optional[Loudness]:
        """Run one ebur128 pass (``args`` up to the filter) and parse it."""
        try:
            result = run_ffmpeg(args + ["-f", "null", "-"], capture_output=True, timeout=timeout)
        except Exception as e:  # timeout, missing binary...
            print(f"Loudness measurement failed: {e}")
            return None
        if result.returncode != 0:
            print(f"Loudness measurement failed: {(result.stderr or '')[-300:]}")
            return None
        return parse_ebur128_summary(result.stderr)

    def measure_ranges(
        self,
        input_file: Path,
        ranges: List[tuple],
        rumble: bool = False,
        declick: str = "off",
        hum: int = 0,
    ) -> Optional[Loudness]:
        """Loudness of the concatenation of ``ranges`` of the source *after* the clean-up
        filters (rumble, hum notch, declick), as one programme.

        Each range is ``(start, end)`` or ``(start, end, declick)``; the third element
        (None = ``declick``) is that track's own click-removal strength, so every range is
        measured through the chain its export runs.

        Integrated loudness is measured on the concatenation (never an average of
        per-track values) in one streaming ffmpeg pass: one seeked input per range,
        concatenated, so no recording is loaded into Python.  Each range is cut exactly
        as ``extract_track`` cuts it when album gain is on (a gain counts as processing,
        so the export always reads a padded window and trims it sample-exactly): same
        seek, duration and trim samples, with the clean-up filters in between.  Only an
        unprobeable source falls back to the plain ``-ss``/``-t`` cut, as the export does.
        (An ``aselect`` over the whole source would keep or drop whole decoder frames and
        leak audio next to a range's edges; an unpadded ``-ss``/``-t`` cut differs from
        the export's trimmed window by a sample on some ranges.)"""
        if not ranges:
            return None
        # Each range runs at the strength the export runs for this source (Light above 48 kHz), so the
        # gain is measured on the same signal; the timeout grows with the measured audio like the export's.
        _, source_rate = self.probe_info(input_file)
        cuts = [
            (cut[0], cut[1], effective_declick((cut[2] if len(cut) > 2 else None) or declick, source_rate))
            for cut in ranges
        ]
        measured_s = sum(end - start for start, end, _ in cuts)
        timeout = max(MEASURE_TIMEOUT_MIN_S, extract_timeout_s(measured_s, source_rate))
        args = ["-hide_banner", "-nostats"]
        parts = []
        for index, (start, end, strength) in enumerate(cuts):
            chain = build_export_filters(rumble, strength, hum=hum) or "anull"
            window = self.padded_cut(input_file, start, end)
            if window:
                seek_s, read_dur, trim_start, trim_end = window
                args += seek_args(seek_s, read_dur) + ["-i", str(input_file)]
                range_chain = f"{chain},{trim_filter(trim_start, trim_end)}"
            else:  # source can't be probed: unpadded, as extract_track falls back too
                args += ["-ss", str(start), "-t", str(end - start), "-i", str(input_file)]
                range_chain = chain
            parts.append(f"[{index}:a]{range_chain}[s{index}]")
        joined = "".join(f"[s{index}]" for index in range(len(cuts)))
        graph = (
            ";".join(parts)
            + f";{joined}concat=n={len(cuts)}:v=0:a=1,ebur128=peak=true:framelog=quiet"
        )
        return self._measure(args + ["-filter_complex", graph], timeout=timeout)

    def measure_file(self, file_path: Path) -> Optional[Loudness]:
        """Loudness of one finished file."""
        return self._measure(
            ["-hide_banner", "-nostats", "-i", str(file_path),
             "-af", "ebur128=peak=true:framelog=quiet"]
        )

    def measure_files(self, file_paths: List[Path]) -> Optional[Loudness]:
        """Loudness of several finished files played back to back (ffmpeg ``concat``).

        All files come from one recording and one export, so they share sample rate and
        channel layout, which ``concat`` requires."""
        if not file_paths:
            return None
        if len(file_paths) == 1:
            return self.measure_file(file_paths[0])
        args = ["-hide_banner", "-nostats"]
        for path in file_paths:
            args += ["-i", str(path)]
        inputs = "".join(f"[{index}:a]" for index in range(len(file_paths)))
        graph = f"{inputs}concat=n={len(file_paths)}:v=0:a=1,ebur128=peak=true:framelog=quiet"
        return self._measure(args + ["-filter_complex", graph])

    def extract_track(
        self,
        input_file: Path,
        track: Track,
        output_file: Path,
        output_format: str = "flac",
        verbose: bool = False,
        rumble: bool = False,
        declick: str = "off",
        gain_db: Optional[float] = None,
        bit_depth: str = "source",
        hum: int = 0,
    ) -> bool:
        """
        Extract a single track and convert to the specified format.

        Args:
            input_file: Source audio file
            track: Track object with start/end times
            output_file: Output file path
            output_format: One of 'flac', 'mp3', 'aiff'
            verbose: Print detailed output
            rumble: apply the 15 Hz rumble high-pass
            declick: click/pop removal strength (off|light|medium|strong)
            hum: mains frequency (50/60) for the hum notch, 0 = off
            gain_db: optional pure gain applied after the filters (album gain)
            bit_depth: "source" (16-bit sources stay 16-bit) or "24"; FLAC/AIFF only

        Returns:
            True if successful
        """
        if verbose:
            print(f"Extracting {track.vinyl_number or f'Track {track.number}'}: {output_file.name}")

        format_config = OUTPUT_FORMATS.get(output_format, OUTPUT_FORMATS["flac"])

        depth = 16
        if output_format in ("flac", "aiff"):
            source_depth = self.get_source_bit_depth(input_file) if bit_depth == "source" else None
            depth = target_bit_depth(bit_depth, source_depth)
        # Probed once per source (cached); the rate picks the click-removal strength and timeout.
        _, source_rate = self.probe_info(input_file)
        declick = effective_declick(declick, source_rate)
        # Dither only when processing runs; an unprocessed 16 -> 16 cut stays bit-exact.
        parts = split_export_filters(
            rumble,
            declick,
            gain_db=gain_db,
            dither_to_16=(depth == 16 and output_format in ("flac", "aiff")),
            hum=hum,
        )
        # Filtered cuts are read with pre/post-roll and trimmed sample-exactly
        # after the filters (dither last); unfiltered cuts stay untouched.
        window = self.padded_cut(input_file, track.start, track.end) if parts else None
        # -ss/-t before -i: input-side seek, so ffmpeg jumps straight to the
        # track instead of decoding everything before it. Sample-accurate for
        # PCM WAV/AIFF input.
        if window:
            seek_s, read_dur, trim_start, trim_end = window
            args = seek_args(seek_s, read_dur) + ["-i", str(input_file)]
        else:
            args = [
                "-ss",
                str(track.start),
                "-t",
                str(track.duration),
                "-i",
                str(input_file),
            ]

        # Add codec-specific args
        args.extend(format_config["codec_args"])
        args.extend(depth_codec_args(output_format, depth))

        # Add FLAC compression level if applicable
        if output_format == "flac":
            args.extend(["-compression_level", str(self.flac_compression)])

        # Add the filter chain if processing is on
        if parts:
            main, dither = parts
            if window:
                main = f"{main},{trim_filter(trim_start, trim_end)}"
            args.extend(["-af", f"{main},{dither}" if dither else main])

        args.extend([
            "-y",  # Overwrite output file
            str(output_file),
        ])

        try:
            result = run_ffmpeg(
                args,
                capture_output=True,
                timeout=extract_timeout_s(track.duration, source_rate),
            )

            if result.returncode != 0:
                print(f"Error: ffmpeg failed: {result.stderr}")
                return False

            # Verify output file exists and has reasonable size
            if not output_file.exists():
                print(f"Error: Output file not created: {output_file}")
                return False

            if output_file.stat().st_size < 1000:
                print(f"Error: Output file suspiciously small: {output_file}")
                return False

            # Verify duration is close to expected
            actual_duration = self.get_audio_duration(output_file)
            if actual_duration is None:
                print(f"Warning: Could not verify duration of {output_file}")
            elif abs(actual_duration - track.duration) > 2.0:
                print(
                    f"Warning: Duration mismatch for {output_file}: "
                    f"expected {track.duration:.1f}s, got {actual_duration:.1f}s"
                )

            return True

        except subprocess.TimeoutExpired:
            print(f"Error: extracting {output_file.name} timed out after {extract_timeout_s(track.duration, source_rate):.0f} s")
            return False
        except Exception as e:
            print(f"Error extracting track: {e}")
            return False

    def validate_audio_file(self, file_path: Path) -> Tuple[bool, str]:
        """
        Validate that file is a valid audio file.

        Args:
            file_path: Path to file

        Returns:
            (is_valid, message)
        """
        if not file_path.exists():
            return False, f"File not found: {file_path}"

        if not file_path.is_file():
            return False, f"Not a file: {file_path}"

        if file_path.stat().st_size == 0:
            return False, f"File is empty: {file_path}"

        # Check extension
        if file_path.suffix.lower() not in SUPPORTED_INPUT_EXTENSIONS:
            return False, (
                f"Unsupported format: {file_path.suffix}. "
                f"Supported: {', '.join(SUPPORTED_INPUT_EXTENSIONS)}"
            )

        # Try to get duration (validates it's a readable audio file)
        duration = self.get_audio_duration(file_path)
        if duration is None:
            return False, f"Not a valid audio file: {file_path}"

        if duration < 60:
            return False, f"Audio file too short ({duration:.1f}s): {file_path}"

        return True, f"Valid audio file ({duration / 60:.1f} minutes)"
