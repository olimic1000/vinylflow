"""Value types crossing the Session/Pipeline seam."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Optional


@dataclass(frozen=True)
class OutputSpec:
    """What the caller wants the Pipeline to produce."""

    output_format: str
    output_dir: Path
    flac_compression: int = 5
    rumble_filter: bool = False
    declick: str = "off"  # off | light | medium | strong
    hum_freq: int = 0  # mains-hum notch frequency, 50 | 60; 0 = off
    bit_depth: str = "source"  # source | 24 (FLAC/AIFF)
    track_numbering: str = "sequential_disc_per_lp"
    album_description: bool = False  # Wikipedia lead paragraph in the Comment tag
    split_works: tuple[str, ...] = ()  # positions of the index (umbrella) tracks the user split into parts
    # The user's own tracks and renamed titles, ``(position, title)``; applied to a per-job copy of
    # the Discogs release (metadata_handler.with_custom_tracks).
    custom_tracks: tuple[tuple[str, str], ...] = ()
    prefix_part_titles: bool = True  # split (index) track parts titled "Work: Movement"; False = bare part title


@dataclass(frozen=True)
class ProgressEvent:
    """One observable step of a Pipeline run.

    The Pipeline emits these via the caller-supplied callback.  Adapters
    (WebSocket broadcaster, CLI stdout printer) consume the same shape.
    """

    phase: str
    fraction: float
    message: str
    track_index: Optional[int] = None
    track_total: Optional[int] = None
    error: Optional[str] = None


@dataclass
class ProcessingRun:
    """Record of one Pipeline execution attempt against a Session.

    A Session may accumulate multiple runs over its lifetime (re-process
    after fixing mappings).  ``last_run`` on the Session points at the
    most recent.

    ``final_fraction`` and ``message`` track current progress while the
    run is in flight; on completion ``final_fraction`` is set to 1.0.
    """

    started_at: datetime
    completed_at: Optional[datetime] = None
    output_folder: Optional[Path] = None
    output_files: list[str] = field(default_factory=list)
    final_fraction: float = 0.0
    message: str = ""
    error: Optional[str] = None
