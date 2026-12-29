"""Pipeline — turns a Ready Session into a Complete Session.

Runs the mechanical sequence: fetch Release → write Output Folder →
download cover art → for each mapped boundary, ffmpeg-extract → tag →
rename.  Reports progress through a caller-supplied callback so
WebSocket and CLI can subscribe with tiny adapters.

The Pipeline mutates ``session`` (link_release, mark_processing,
mark_complete, mark_failed).  On any exception it marks the Session
``FAILED`` and re-raises.

This function is synchronous — wrap it in ``asyncio.to_thread`` if you
need the calling event loop to stay responsive while ffmpeg runs.
"""

from __future__ import annotations

import logging
import os
import sys
import traceback
from datetime import datetime
from pathlib import Path
from typing import Callable

# audio_processor and metadata_handler live at the project root, not
# under backend/.  api.py extends sys.path before importing them; do
# the same here so the package can be imported from a CLI entry point
# without depending on api.py to set up the path first.
_PROJECT_ROOT = Path(__file__).resolve().parents[2]
if str(_PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(_PROJECT_ROOT))

from audio_processor import (
    OUTPUT_FORMATS,
    AudioProcessor,
    Loudness,
    Track,
    album_gain_db,
    format_replaygain_gain,
    format_replaygain_peak,
    replaygain_gain_db,
)
from album_description import STATUS_ERROR, STATUS_FOUND, compose_comment
from metadata_handler import MetadataHandler

from .events import OutputSpec, ProcessingRun, ProgressEvent
from .session import Session, SessionState

logger = logging.getLogger(__name__)

ProgressCallback = Callable[[ProgressEvent], None]

OVERWRITES_SOURCE = (
    "This export would overwrite the recording being split. "
    "Choose a different output folder or format."
)


def run(
    session: Session,
    spec: OutputSpec,
    release_id: int,
    audio_processor: AudioProcessor,
    metadata_handler: MetadataHandler,
    on_progress: ProgressCallback,
) -> None:
    if not session.boundaries:
        raise ValueError("session.boundaries must be set before pipeline.run")

    run_record = ProcessingRun(started_at=datetime.now())

    try:
        on_progress(
            ProgressEvent(
                phase="fetching_release",
                fraction=0.2,
                message="Fetching release metadata from Discogs...",
            )
        )

        release = metadata_handler.get_release_by_id(release_id)
        if not release:
            raise RuntimeError("Failed to fetch Discogs release")

        session.link_release(release)
        session.mark_processing(run_record)

        tracks = _build_tracks(session)

        album_folder = Path(spec.output_dir) / metadata_handler.create_album_folder_name(release)
        ext = OUTPUT_FORMATS[spec.output_format]["extension"]
        # The index tracks the user split: the client says so, the job's own positions cannot
        # (a side exported alone still numbers after a split work on the other side).
        split_works = list(spec.split_works)
        # Every (temp, final) path this export writes, decided before anything is written: none
        # may be the source, e.g. an earlier export picked again to re-split it. The loop uses
        # these exact paths.
        targets = [
            (
                album_folder / f"temp_{track.vinyl_number}{ext}",
                album_folder / metadata_handler.create_track_filename(
                    track, release, spec.output_format, split_works,
                    prefix_part_titles=spec.prefix_part_titles,
                ),
            )
            for track in tracks
        ]
        if any(_same_file(path, session.source_audio) for pair in targets for path in pair):
            raise RuntimeError(OVERWRITES_SOURCE)

        album_folder.mkdir(parents=True, exist_ok=True)

        comment = None
        if spec.album_description:
            comment = _lookup_album_comment(
                metadata_handler, release.id, getattr(release, "master_id", None), on_progress
            )

        on_progress(
            ProgressEvent(
                phase="downloading_cover",
                fraction=0.3,
                message="Downloading cover art...",
            )
        )

        cover_data = None
        if release.cover_url:
            cover_path = album_folder / "folder.jpg"
            if metadata_handler.download_cover_art(release.cover_url, cover_path):
                cover_data = metadata_handler.prepare_cover_for_embedding(cover_path)

        output_files: list[str] = []
        total = len(tracks)

        # One gain for every track, measured once on the active ranges after the clean-up
        # filters; the shared chain then also dithers a 16-bit target.
        gain_db = None
        if spec.album_gain:
            gain_db = _measure_album_gain(session, spec, tracks, audio_processor, on_progress)

        for i, track in enumerate(tracks):
            fraction = 0.4 + (i / total) * 0.5
            on_progress(
                ProgressEvent(
                    phase="extracting",
                    fraction=fraction,
                    message=f"Processing track {i + 1}/{total}...",
                    track_index=i + 1,
                    track_total=total,
                )
            )

            temp_output, final_path = targets[i]

            extracted = audio_processor.extract_track(
                session.source_audio,
                track,
                temp_output,
                spec.output_format,
                rumble=spec.rumble_filter,
                declick=track.declick or spec.declick,
                gain_db=gain_db,
                bit_depth=spec.bit_depth,
                hum=spec.hum_freq,
            )
            if not extracted:
                # ffmpeg failed or timed out and may have left a partial file: never tag or
                # keep it as a finished track.
                temp_output.unlink(missing_ok=True)
                raise RuntimeError(
                    f"Could not extract track {track.vinyl_number or track.number} "
                    "(see the log for the ffmpeg error)"
                )

            tag_extras = {"comment": comment} if comment else {}  # only when found: default call unchanged
            metadata_handler.tag_file(
                temp_output, track, release, cover_data, spec.output_format,
                track_numbering=spec.track_numbering,
                split_works=split_works,
                prefix_part_titles=spec.prefix_part_titles,
                **tag_extras,
            )

            temp_output.rename(final_path)

            output_files.append(final_path.name)

        if spec.replaygain:
            _write_replaygain_tags(
                [album_folder / name for name in output_files],
                spec.output_format, audio_processor, metadata_handler, on_progress,
            )

        session.mark_complete(album_folder, output_files)

        on_progress(
            ProgressEvent(
                phase="complete",
                fraction=1.0,
                message="Complete!",
            )
        )

    except Exception as e:
        on_progress(
            ProgressEvent(
                phase="error",
                fraction=run_record.final_fraction,
                message=f"Processing failed: {e}",
                error=str(e),
            )
        )
        if session.state == SessionState.PROCESSING:
            session.mark_failed(str(e))
        raise


def _measure_album_gain(session, spec, tracks, audio_processor, on_progress):
    """Measure the active track ranges (post clean-up filters) and return the album
    gain in dB, or None (with a progress warning) if it can't be measured."""
    on_progress(
        ProgressEvent(
            phase="measuring_loudness",
            fraction=0.32,
            message="Measuring album loudness...",
        )
    )
    try:
        loudness = audio_processor.measure_ranges(
            session.source_audio,
            [(t.start, t.end, t.declick or spec.declick) for t in tracks],  # as extract_track gets it
            spec.rumble_filter,
            spec.declick,
            hum=spec.hum_freq,
        )
        gain = album_gain_db(loudness)
    except Exception:
        traceback.print_exc()
        gain = None
        loudness = None

    if gain is None:
        message = "Warning: could not measure album loudness - album gain skipped"
    else:
        message = f"Album gain {gain:+.1f} dB (from {loudness.integrated:.1f} LUFS)"
    on_progress(ProgressEvent(phase="measuring_loudness", fraction=0.38, message=message))
    return gain


def _write_replaygain_tags(paths, output_format, audio_processor, metadata_handler, on_progress):
    """Tag exactly the files this job wrote (``paths``; never a glob of the folder, which may
    hold older exports) with ReplayGain 2.0 track and album values, measured on the finished
    files.  Measurement or tagging failures skip the tags with a ``Warning:`` progress
    event; they never fail the job.
    """
    # Two cuts on one position share an output file: it counts (and is tagged) once.
    paths = list(dict.fromkeys(paths))
    total = len(paths)
    if total == 0:
        return False
    per_file = []
    for i, path in enumerate(paths):
        on_progress(
            ProgressEvent(
                phase="replaygain",
                fraction=0.9 + (i / total) * 0.04,
                message=f"Measuring loudness for ReplayGain {i + 1}/{total}...",
                track_index=i + 1,
                track_total=total,
            )
        )
        try:
            per_file.append(audio_processor.measure_file(path))
        except Exception:
            traceback.print_exc()
            per_file.append(None)

    on_progress(
        ProgressEvent(
            phase="replaygain",
            fraction=0.94,
            message="Measuring album loudness for ReplayGain...",
        )
    )
    try:
        album = audio_processor.measure_files(paths)
        if album is not None:
            # The album peak is never below any track's own peak.
            album = Loudness(album.integrated, max([album.true_peak] + [loud.true_peak for loud in per_file if loud]))
    except Exception:
        traceback.print_exc()
        album = None

    album_gain = format_replaygain_gain(replaygain_gain_db(album)) if album else None
    album_peak = format_replaygain_peak(album.true_peak) if album else None

    write_failures = 0
    for path, loud in zip(paths, per_file):
        if loud is None and album is None:
            continue  # nothing to write for this file
        try:
            ok = metadata_handler.write_replaygain(
                path,
                output_format,
                format_replaygain_gain(replaygain_gain_db(loud)) if loud else None,
                format_replaygain_peak(loud.true_peak) if loud else None,
                album_gain,
                album_peak,
            )
        except Exception:
            traceback.print_exc()
            ok = False
        write_failures += 0 if ok else 1

    # Say what actually happened; each problem is named, none fails the job.
    problems = []
    if album is None:
        problems.append("album tags skipped (album loudness could not be measured)")
    unmeasured = sum(1 for loud in per_file if loud is None)
    if unmeasured:
        problems.append(f"track tags missing for {unmeasured} of {total} files")
    if write_failures:
        problems.append(f"tags could not be written for {write_failures} of {total} files")
    if problems:
        message = "Warning: ReplayGain " + "; ".join(problems)
    else:
        message = f"ReplayGain tags written (album {album_gain})"
    on_progress(ProgressEvent(phase="replaygain", fraction=0.98, message=message))
    return not problems


def _lookup_album_comment(metadata_handler, release_id, master_id, on_progress):
    """The Comment tag text for this export, or None to keep the default call and comment.

    A lookup error only warns (``Warning:`` prefix); it never fails the job.
    """
    on_progress(
        ProgressEvent(phase="fetching_description", fraction=0.25, message="Fetching album description...")
    )
    try:
        result = metadata_handler.album_descriptions.lookup(release_id, master_id)
    except Exception:
        # lookup() is meant never to raise; a bug in it must show in the log, not fail the export.
        logger.exception("Album description lookup for release %s raised", release_id)
        result = None
    if result is not None and result.status == STATUS_FOUND:
        return compose_comment(result.text)
    if result is None or result.status == STATUS_ERROR:
        on_progress(
            ProgressEvent(
                phase="fetching_description",
                fraction=0.25,
                message="Warning: Album description unavailable; comment left as 'Digitized from vinyl'",
            )
        )
    return None


def _same_file(path: Path, source: Path) -> bool:
    """True when writing ``path`` would replace ``source``: the same resolved path, or, when
    ``path`` exists, the same file under another spelling (other case on macOS, a hard link)."""
    if path.resolve() == source.resolve():
        return True
    try:
        return path.exists() and os.path.samefile(path, source)
    except OSError:
        return False


def _build_tracks(session: Session) -> list[Track]:
    """Convert Session boundaries into Tracks with vinyl_number and the optional
    per-track ``declick`` override applied (``None`` = the export's setting; ``"off"`` is an
    override that skips click removal for that track).

    Boundaries may be either ``audio_processor.Track`` (set by /api/analyze)
    or pydantic ``TrackBoundary`` (set by /api/process when the user
    manually edited regions).  Both expose .number/.start/.end.
    """
    tracks: list[Track] = []
    for b in session.boundaries:
        t = Track(number=b.number, start=b.start, end=b.end)
        existing = getattr(b, "vinyl_number", None)
        if existing is not None:
            t.vinyl_number = existing
        t.declick = getattr(b, "declick", None) or None
        if t.number in session.mappings:
            t.vinyl_number = session.mappings[t.number]
        tracks.append(t)
    return tracks
