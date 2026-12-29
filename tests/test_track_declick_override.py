"""Per-track click-removal override: model, validation, pipeline hand-over, real filter chains."""

import os
import shutil
import sys
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, os.path.dirname(__file__))

from audio_processor import DECLICK_PRESETS, AudioProcessor, Track  # noqa: E402
from backend.api import TrackBoundary, app, session_store  # noqa: E402
from backend.sessions import OutputSpec, SessionStore, pipeline  # noqa: E402
from test_pipeline import FakeAudio, FakeMetadata, FakeRelease  # noqa: E402

client = TestClient(app)


@dataclass
class BoundaryWithOverride:
    number: int
    start: float
    end: float
    declick: Optional[str] = None


def run_pipeline(tmp_path: Path, overrides, panel="light"):
    """Export three tracks through the real pipeline with fake audio/metadata; returns the
    ``declick`` each extraction was asked for."""
    source = tmp_path / "source.wav"
    source.write_bytes(b"fake-source")
    session = SessionStore().create(
        session_id="s", source_audio=source, source_filename="source.wav",
        source_duration=180.0, source_size=11,
    )
    session.set_boundaries([BoundaryWithOverride(i + 1, i * 60.0, (i + 1) * 60.0, o)
                            for i, o in enumerate(overrides)])
    session.set_mappings({1: "A1", 2: "A2", 3: "A3"})
    audio = FakeAudio()
    spec = OutputSpec(output_format="flac", output_dir=tmp_path / "out", declick=panel)
    pipeline.run(session, spec, 1, audio, FakeMetadata(FakeRelease(id=1)), lambda event: None)
    return [kwargs["declick"] for kwargs in audio.extract_kwargs]


def test_override_beats_the_panel_per_track_and_off_is_an_override(tmp_path):
    assert run_pipeline(tmp_path, [None, "strong", "off"], panel="light") == ["light", "strong", "off"]


def test_no_override_anywhere_uses_the_panel_strength(tmp_path):
    assert run_pipeline(tmp_path, [None, None, None], panel="medium") == ["medium"] * 3


def test_detected_tracks_without_the_attribute_use_the_panel(tmp_path):
    """Boundaries from /api/analyze are plain Tracks (declick None), not pydantic models."""
    assert Track(1, 0.0, 1.0).declick is None


needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")


@needs_ffmpeg
def test_override_reaches_the_ffmpeg_filter_chain(tmp_path, monkeypatch):
    """End to end through the real extract_track: each track's -af carries its own preset."""
    from audio_processor import run_ffmpeg
    source = tmp_path / "s.wav"
    run_ffmpeg(["-y", "-f", "lavfi", "-i", "anoisesrc=d=6:c=pink:r=44100:a=0.3:seed=3",
                "-ac", "2", "-c:a", "pcm_s16le", str(source)], capture_output=True, check=True)
    import audio_processor
    calls = []
    real = audio_processor.run_ffmpeg
    audio = AudioProcessor()

    def spy(args, **kwargs):
        calls.append(list(args))
        return real(args, **kwargs)

    monkeypatch.setattr(audio_processor, "run_ffmpeg", spy)
    for i, level in enumerate(["light", "strong", "off"]):
        assert audio.extract_track(source, Track(i + 1, 1.0, 3.0), tmp_path / f"o{i}.flac", "flac", declick=level)
    chains = [c[c.index("-af") + 1] if "-af" in c else "" for c in calls if "-y" in c]
    assert DECLICK_PRESETS["light"] in chains[0]
    assert DECLICK_PRESETS["strong"] in chains[1] and DECLICK_PRESETS["light"] not in chains[1]
    assert "adeclick" not in chains[2]


# --- API ---------------------------------------------------------------------------

def test_track_boundary_model_carries_optional_declick():
    assert TrackBoundary(number=1, start=0, end=1, duration=1).declick is None
    assert TrackBoundary(number=1, start=0, end=1, duration=1, declick="strong").declick == "strong"


def test_process_rejects_a_bad_per_track_declick(tmp_path):
    src = tmp_path / "s.wav"
    src.write_bytes(b"x")
    sid = str(uuid.uuid4())
    session_store.create(session_id=sid, source_audio=src, source_filename="s.wav",
                         source_duration=60.0, source_size=1)
    try:
        response = client.post("/api/process", json={
            "file_id": sid, "release_id": 1, "track_mapping": [],
            "track_boundaries": [{"number": 1, "start": 0, "end": 30, "duration": 30, "declick": "nuclear"}],
        })
        assert response.status_code == 422
    finally:
        session_store.remove(sid)
