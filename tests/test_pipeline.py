"""Pipeline tests using fakes for AudioProcessor / MetadataHandler.

These verify orchestration: progress events fire in the right order,
the Session moves through Processing → Complete (or Failed) correctly,
and adapter calls happen with the expected arguments.  Real ffmpeg /
Mutagen behavior is covered separately by integration runs in the
desktop app — these tests exist so the orchestration can be changed
with confidence.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

import pytest

from audio_processor import Loudness, format_replaygain_gain, format_replaygain_peak
from backend.sessions import (
    OutputSpec,
    ProgressEvent,
    Session,
    SessionState,
    SessionStore,
    pipeline,
)


@dataclass
class FakeRelease:
    id: int
    artist: str = "Test Artist"
    title: str = "Test Album"
    cover_url: Optional[str] = None


class FakeMetadata:
    def __init__(self, release: Optional[FakeRelease] = None) -> None:
        self.release = release
        self.tag_calls: list[tuple[Any, ...]] = []
        self.replaygain_calls: list[tuple[Any, ...]] = []
        self.replaygain_error: Optional[Exception] = None
        self.replaygain_ok = True  # the real write_replaygain returns False when it could not tag

    def get_release_by_id(self, release_id: int):
        return self.release

    def create_album_folder_name(self, release: FakeRelease) -> str:
        return f"{release.artist} - {release.title}"

    def download_cover_art(self, url: str, path: Path) -> bool:
        path.write_bytes(b"fake-cover")
        return True

    def prepare_cover_for_embedding(self, path: Path) -> bytes:
        return b"fake-cover-bytes"

    def tag_file(self, file_path, track, release, cover_data, output_format, track_numbering="vinyl",
                 split_works=None, prefix_part_titles=True):
        self.tag_calls.append((file_path, track.vinyl_number, output_format))

    def write_replaygain(self, file_path, output_format, track_gain, track_peak, album_gain, album_peak):
        if self.replaygain_error:
            raise self.replaygain_error
        self.replaygain_calls.append((Path(file_path).name, track_gain, track_peak, album_gain, album_peak))
        return self.replaygain_ok

    def create_track_filename(self, track, release, output_format, split_works=None,
                              prefix_part_titles=True) -> str:
        return f"{track.vinyl_number}-track.{output_format}"


class FakeAudio:
    def __init__(self) -> None:
        self.extract_calls: list[tuple[Path, str]] = []
        self.extract_kwargs: list[dict] = []
        # Loudness fakes: a value is returned, an Exception instance is raised.  Defaults give
        # every file the same loudness; ``album`` is what the combined measurement returns.
        self.range_loudness: Any = Loudness(-20.0, -4.0)
        self.file_loudness: Any = Loudness(-20.0, -3.0)
        self.album_loudness: Any = Loudness(-20.0, -10.0)  # peak below the tracks': must not win
        self.measure_ranges_calls: list[tuple] = []
        self.measured_files: list[Path] = []
        self.measured_album_paths: list[list[Path]] = []

    @staticmethod
    def _answer(value):
        if isinstance(value, Exception):
            raise value
        return value

    def measure_ranges(self, source, ranges, rumble=False, declick="off", hum=0):
        self.measure_ranges_calls.append((source, list(ranges), rumble, declick, hum))
        return self._answer(self.range_loudness)

    def measure_file(self, path):
        self.measured_files.append(Path(path))
        value = self.file_loudness
        return self._answer(value(path) if callable(value) else value)

    def measure_files(self, paths):
        self.measured_album_paths.append([Path(path) for path in paths])
        return self._answer(self.album_loudness)

    def extract_track(self, source, track, output, output_format, **kwargs):
        # Touch the file so the rename in pipeline.run succeeds.
        Path(output).write_bytes(b"fake-audio")
        self.extract_calls.append((Path(output), track.vinyl_number))
        self.extract_kwargs.append(kwargs)
        return True  # the real extract_track reports success with True


@dataclass
class FakeBoundary:
    number: int
    start: float
    end: float


@pytest.fixture
def session(tmp_path: Path) -> Session:
    src = tmp_path / "source.wav"
    src.write_bytes(b"fake-source")
    s = SessionStore().create(
        session_id="sess-1",
        source_audio=src,
        source_filename="source.wav",
        source_duration=120.0,
        source_size=len(b"fake-source"),
    )
    s.set_boundaries([FakeBoundary(1, 0.0, 60.0), FakeBoundary(2, 60.0, 120.0)])
    s.set_mappings({1: "A1", 2: "A2"})
    return s


@pytest.fixture
def spec(tmp_path: Path) -> OutputSpec:
    return OutputSpec(output_format="flac", output_dir=tmp_path / "out")


def test_happy_path(session: Session, spec: OutputSpec):
    audio = FakeAudio()
    metadata = FakeMetadata(release=FakeRelease(id=99, cover_url="https://example/cover.jpg"))
    events: list[ProgressEvent] = []

    pipeline.run(
        session=session,
        spec=spec,
        release_id=99,
        audio_processor=audio,
        metadata_handler=metadata,
        on_progress=events.append,
    )

    assert session.state == SessionState.COMPLETE
    assert session.last_run is not None
    assert session.last_run.output_files == ["A1-track.flac", "A2-track.flac"]
    assert session.last_run.output_folder == spec.output_dir / "Test Artist - Test Album"

    phases = [e.phase for e in events]
    assert phases == [
        "fetching_release",
        "downloading_cover",
        "extracting",
        "extracting",
        "complete",
    ]
    assert events[-1].fraction == 1.0

    extract_outputs = [c[1] for c in audio.extract_calls]
    assert extract_outputs == ["A1", "A2"]
    tag_formats = [c[2] for c in metadata.tag_calls]
    assert tag_formats == ["flac", "flac"]


def test_audio_processing_options_reach_every_extraction(session, tmp_path):
    spec = OutputSpec(
        output_format="flac", output_dir=tmp_path / "out",
        rumble_filter=True, declick="strong", bit_depth="24",
    )
    audio = FakeAudio()
    pipeline.run(session, spec, 99, audio, FakeMetadata(release=FakeRelease(id=99)), lambda event: None)
    assert audio.extract_kwargs == [
        {"rumble": True, "declick": "strong", "gain_db": None, "bit_depth": "24", "hum": 0}
    ] * 2


def test_skips_cover_download_when_release_has_no_cover(session, spec):
    audio = FakeAudio()
    metadata = FakeMetadata(release=FakeRelease(id=99, cover_url=None))
    events: list[ProgressEvent] = []

    pipeline.run(
        session=session, spec=spec, release_id=99,
        audio_processor=audio, metadata_handler=metadata, on_progress=events.append,
    )

    assert session.state == SessionState.COMPLETE
    # Cover phase event still fires; just no download.
    assert "downloading_cover" in [e.phase for e in events]


def test_release_not_found_marks_session_failed_and_raises(session, spec):
    audio = FakeAudio()
    metadata = FakeMetadata(release=None)
    events: list[ProgressEvent] = []

    with pytest.raises(RuntimeError, match="Failed to fetch"):
        pipeline.run(
            session=session, spec=spec, release_id=99,
            audio_processor=audio, metadata_handler=metadata, on_progress=events.append,
        )

    # Session was never moved to PROCESSING (release lookup failed first),
    # so it stays READY — but an error event still fires for the UI.
    assert session.state == SessionState.READY
    assert events[-1].phase == "error"
    assert "Failed to fetch" in events[-1].message


def test_extract_failure_marks_session_failed(session, spec):
    class BrokenAudio:
        def extract_track(self, *a, **kw):
            raise RuntimeError("ffmpeg crashed")

    metadata = FakeMetadata(release=FakeRelease(id=99))
    events: list[ProgressEvent] = []

    with pytest.raises(RuntimeError, match="ffmpeg"):
        pipeline.run(
            session=session, spec=spec, release_id=99,
            audio_processor=BrokenAudio(),
            metadata_handler=metadata, on_progress=events.append,
        )

    assert session.state == SessionState.FAILED
    assert session.last_run is not None
    assert "ffmpeg" in (session.last_run.error or "")
    assert events[-1].phase == "error"


def test_a_failed_extraction_fails_the_job_and_leaves_no_file(session, spec):
    class TimingOutAudio:
        """Like a real ffmpeg timeout: leaves a partial temp file and returns False."""

        def __init__(self) -> None:
            self.extracted: list[Path] = []

        def extract_track(self, source, track, output, output_format, **kwargs):
            Path(output).write_bytes(b"partial")
            self.extracted.append(Path(output))
            return False

    audio = TimingOutAudio()
    metadata = FakeMetadata(release=FakeRelease(id=99))
    events: list[ProgressEvent] = []

    with pytest.raises(RuntimeError, match="Could not extract track A1"):
        pipeline.run(
            session=session, spec=spec, release_id=99,
            audio_processor=audio, metadata_handler=metadata, on_progress=events.append,
        )

    assert session.state == SessionState.FAILED
    assert "A1" in (session.last_run.error or "")
    assert events[-1].phase == "error"
    album_folder = spec.output_dir / "Test Artist - Test Album"
    assert not audio.extracted[0].exists()
    assert not list(album_folder.glob("*.flac"))
    assert metadata.tag_calls == []
    assert len(audio.extracted) == 1  # the next track was never attempted


def test_pipeline_requires_boundaries(session, spec):
    session.boundaries = []
    metadata = FakeMetadata(release=FakeRelease(id=99))

    with pytest.raises(ValueError, match="boundaries"):
        pipeline.run(
            session=session, spec=spec, release_id=99,
            audio_processor=FakeAudio(),
            metadata_handler=metadata,
            on_progress=lambda e: None,
        )


def test_re_processing_a_complete_session(session, spec):
    audio = FakeAudio()
    metadata = FakeMetadata(release=FakeRelease(id=99))

    pipeline.run(
        session=session, spec=spec, release_id=99,
        audio_processor=audio, metadata_handler=metadata,
        on_progress=lambda e: None,
    )
    assert session.state == SessionState.COMPLETE

    # User adjusts mapping and re-runs.
    session.set_mappings({1: "B1", 2: "B2"})
    pipeline.run(
        session=session, spec=spec, release_id=99,
        audio_processor=audio, metadata_handler=metadata,
        on_progress=lambda e: None,
    )
    assert session.state == SessionState.COMPLETE
    assert session.last_run.output_files == ["B1-track.flac", "B2-track.flac"]


# ---- album description ----

class FakeDescriptions:
    """Stands in for ``AlbumDescriptions``: returns a canned result and records the lookups."""

    def __init__(self, result) -> None:
        self.result = result
        self.lookups: list[tuple[Any, Any]] = []

    def lookup(self, release_id, master_id):
        self.lookups.append((release_id, master_id))
        return self.result


class DescribingMetadata(FakeMetadata):
    """FakeMetadata whose ``tag_file`` also accepts (and records) ``comment``.  The plain
    FakeMetadata deliberately has no such parameter, to prove the default path never passes it."""

    def __init__(self, release, descriptions) -> None:
        super().__init__(release)
        self.album_descriptions = descriptions
        self.comments: list[Any] = []

    def tag_file(self, file_path, track, release, cover_data, output_format, track_numbering="vinyl",
                 split_works=None, prefix_part_titles=True, comment=None):
        self.comments.append(comment)


def run_described(session, spec, metadata):
    events: list[ProgressEvent] = []
    pipeline.run(session=session, spec=spec, release_id=99, audio_processor=FakeAudio(),
                 metadata_handler=metadata, on_progress=events.append)
    return events


def described_spec(tmp_path: Path) -> OutputSpec:
    return OutputSpec(output_format="flac", output_dir=tmp_path / "out", album_description=True)


def test_description_found_tags_every_file_with_composed_comment(session, tmp_path):
    from album_description import DescriptionResult
    descriptions = FakeDescriptions(DescriptionResult("found", "About it.", "T", "https://en.wikipedia.org/wiki/T"))
    release = FakeRelease(id=99)
    release.master_id = 5
    metadata = DescribingMetadata(release, descriptions)
    events = run_described(session, described_spec(tmp_path), metadata)
    assert metadata.comments == ["About it.\nDigitized from vinyl"] * 2
    assert descriptions.lookups == [(99, 5)]
    fetching = [e for e in events if e.phase == "fetching_description"]
    assert [e.fraction for e in fetching] == [0.25]
    assert session.state == SessionState.COMPLETE


def test_description_error_keeps_default_comment_warns_and_succeeds(session, tmp_path):
    from album_description import DescriptionResult
    metadata = DescribingMetadata(FakeRelease(id=99), FakeDescriptions(DescriptionResult("error", None, None, None)))
    events = run_described(session, described_spec(tmp_path), metadata)
    assert metadata.comments == [None, None]
    warnings = [e for e in events if e.message.startswith("Warning:")]
    assert len(warnings) == 1 and warnings[0].fraction == 0.25
    assert "Album description unavailable" in warnings[0].message
    assert session.state == SessionState.COMPLETE


def test_description_none_keeps_default_comment_without_warning(session, tmp_path):
    from album_description import DescriptionResult
    metadata = DescribingMetadata(FakeRelease(id=99), FakeDescriptions(DescriptionResult("none", None, None, None)))
    events = run_described(session, described_spec(tmp_path), metadata)
    assert metadata.comments == [None, None]
    assert not [e for e in events if e.message.startswith("Warning:")]


def test_description_off_never_looks_up_or_passes_comment(session, spec):
    from album_description import DescriptionResult
    descriptions = FakeDescriptions(DescriptionResult("found", "X", "T", "u"))
    metadata = DescribingMetadata(FakeRelease(id=99), descriptions)
    events = run_described(session, spec, metadata)
    assert descriptions.lookups == []
    assert metadata.comments == [None, None]
    assert "fetching_description" not in [e.phase for e in events]


class RaisingDescriptions:
    def lookup(self, release_id, master_id):
        raise RuntimeError("bug in the lookup")


def test_description_lookup_bug_warns_and_logs_but_the_export_succeeds(session, tmp_path, caplog):
    metadata = DescribingMetadata(FakeRelease(id=99), RaisingDescriptions())
    with caplog.at_level("ERROR"):
        events = run_described(session, described_spec(tmp_path), metadata)
    assert session.state == SessionState.COMPLETE
    assert metadata.comments == [None, None]
    assert [e for e in events if e.message.startswith("Warning:") and "Album description unavailable" in e.message]
    assert "bug in the lookup" in caplog.text


# --- an export never overwrites its source -------------------------------------------------

def _case_insensitive(directory: Path) -> bool:
    probe = directory / "case-probe"
    probe.touch()
    try:
        return (directory / "CASE-PROBE").exists()
    finally:
        probe.unlink()


@pytest.mark.parametrize("name", ["A1-track.aiff", "temp_A1.aiff", "a1-TRACK.aiff"],
                         ids=["final path", "temp path", "other case"])
def test_an_export_that_would_overwrite_its_source_fails_and_writes_nothing(tmp_path, name):
    """An earlier AIFF export picked again (desktop "Choose files…") to re-split it with the same
    release: track A1 would replace the source and A2 would be cut from that export."""
    import hashlib

    album = tmp_path / "out" / "Test Artist - Test Album"
    album.mkdir(parents=True)
    if name == "a1-TRACK.aiff" and not _case_insensitive(album):
        pytest.skip("case-sensitive filesystem: the other-case name is a different file")
    src = album / name
    src.write_bytes(b"ORIGINAL-RECORDING" * 100)
    digest = hashlib.sha256(src.read_bytes()).hexdigest()

    s = SessionStore().create(
        session_id="sess-src", source_audio=src.resolve(), source_filename=name,
        source_duration=120.0, source_size=src.stat().st_size, in_place=True,
    )
    s.set_boundaries([FakeBoundary(1, 0.0, 60.0), FakeBoundary(2, 60.0, 120.0)])
    s.set_mappings({1: "A1", 2: "A2"})
    audio = FakeAudio()
    events: list[ProgressEvent] = []

    with pytest.raises(RuntimeError, match="would overwrite the recording"):
        pipeline.run(
            session=s, spec=OutputSpec(output_format="aiff", output_dir=tmp_path / "out"),
            release_id=99, audio_processor=audio,
            metadata_handler=FakeMetadata(release=FakeRelease(id=99, cover_url="https://example/c.jpg")),
            on_progress=events.append,
        )

    assert hashlib.sha256(src.read_bytes()).hexdigest() == digest
    assert audio.extract_calls == []
    assert [p.name for p in album.iterdir()] == [name], "no track, temp or cover file written"
    assert s.state == SessionState.FAILED
    assert events[-1].phase == "error" and "Choose a different output folder" in events[-1].message


def test_a_refused_overwrite_makes_no_description_lookup(tmp_path):
    from album_description import DescriptionResult
    album = tmp_path / "out" / "Test Artist - Test Album"
    album.mkdir(parents=True)
    src = album / "A1-track.flac"
    src.write_bytes(b"ORIGINAL" * 100)
    s = SessionStore().create(
        session_id="sess-desc", source_audio=src.resolve(), source_filename=src.name,
        source_duration=120.0, source_size=src.stat().st_size, in_place=True,
    )
    s.set_boundaries([FakeBoundary(1, 0.0, 60.0), FakeBoundary(2, 60.0, 120.0)])
    s.set_mappings({1: "A1", 2: "A2"})
    descriptions = FakeDescriptions(DescriptionResult("found", "X", "T", "u"))
    with pytest.raises(RuntimeError, match="would overwrite the recording"):
        run_described(s, described_spec(tmp_path), DescribingMetadata(FakeRelease(id=99), descriptions))
    assert descriptions.lookups == []


def test_an_unwritable_output_folder_fails_before_any_description_lookup(tmp_path):
    from album_description import DescriptionResult
    blocker = tmp_path / "out"
    blocker.write_text("a file where the output folder should be")  # mkdir fails
    s = SessionStore().create(
        session_id="sess-mkdir", source_audio=tmp_path / "src.wav", source_filename="src.wav",
        source_duration=120.0, source_size=1, in_place=True,
    )
    s.set_boundaries([FakeBoundary(1, 0.0, 60.0)])
    s.set_mappings({1: "A1"})
    descriptions = FakeDescriptions(DescriptionResult("found", "X", "T", "u"))
    with pytest.raises(OSError):
        run_described(s, described_spec(tmp_path), DescribingMetadata(FakeRelease(id=99), descriptions))
    assert descriptions.lookups == []


# --- album gain and ReplayGain orchestration (fakes; real ffmpeg is in test_pipeline_loudness.py) ---

def messages_of(events):
    return [event.message for event in events]


def run_loudness(session, tmp_path, audio=None, metadata=None, **spec_fields):
    audio = audio or FakeAudio()
    metadata = metadata or FakeMetadata(release=FakeRelease(id=99))
    spec_fields.setdefault("replaygain", True)  # off by default; most of these tests are about it
    spec = OutputSpec(output_format="flac", output_dir=tmp_path / "out", **spec_fields)
    events: list[ProgressEvent] = []
    pipeline.run(session, spec, 99, audio, metadata, events.append)
    return audio, metadata, events


def test_output_spec_defaults_match_the_request_defaults():
    spec = OutputSpec(output_format="flac", output_dir=Path("x"))
    assert spec.replaygain is False and spec.album_gain is False


def test_default_export_measures_nothing_and_writes_no_replaygain_tags(session, spec):
    audio, metadata = FakeAudio(), FakeMetadata(release=FakeRelease(id=99))
    events: list[ProgressEvent] = []
    pipeline.run(session, spec, 99, audio, metadata, events.append)
    assert audio.measure_ranges_calls == [] and audio.measured_files == [] and audio.measured_album_paths == []
    assert metadata.replaygain_calls == []
    assert not any("ReplayGain" in m for m in messages_of(events))


def test_replaygain_runs_with_fakes_and_writes_album_tags(session, tmp_path):
    audio, metadata, events = run_loudness(session, tmp_path)
    assert [name for name, *_ in metadata.replaygain_calls] == ["A1-track.flac", "A2-track.flac"]
    # The album peak is never below any track's own peak, even if the combined pass reports less.
    assert all(call[4] == format_replaygain_peak(-3.0) for call in metadata.replaygain_calls)
    assert all(call[3] == format_replaygain_gain(-18.0 - -20.0) for call in metadata.replaygain_calls)
    assert any("ReplayGain tags written" in m for m in messages_of(events))
    assert audio.measure_ranges_calls == [], "album gain is off: nothing measured before export"


def test_album_gain_measures_the_active_ranges_and_passes_the_gain(session, tmp_path):
    audio, _, events = run_loudness(session, tmp_path, album_gain=True, replaygain=False, rumble_filter=True, declick="light")
    ranges = [(0.0, 60.0, "light"), (60.0, 120.0, "light")]
    assert audio.measure_ranges_calls == [(session.source_audio, ranges, True, "light", 0)]
    assert [kw["gain_db"] for kw in audio.extract_kwargs] == [3.0, 3.0]  # min(-14 - -20, -1 - -4): the peak ceiling binds
    assert any(m.startswith("Album gain ") for m in messages_of(events))


def test_album_gain_is_measured_with_the_hum_notch_and_each_tracks_own_declick(session, tmp_path):
    """The measurement gets exactly the clean-up options every extraction gets."""
    for boundary, override in zip(session.boundaries, ["strong", None]):
        boundary.declick = override
    audio, _, _ = run_loudness(session, tmp_path, album_gain=True, rumble_filter=True, declick="light", hum_freq=50)
    [(_, ranges, rumble, _, hum)] = audio.measure_ranges_calls
    assert ranges == [(0.0, 60.0, "strong"), (60.0, 120.0, "light")] and rumble is True and hum == 50
    assert [(kw["declick"], kw["rumble"], kw["hum"]) for kw in audio.extract_kwargs] == [
        (declick, rumble, hum) for _, _, declick in ranges
    ]


@pytest.mark.parametrize("failing", ["measure_ranges", "measure_file", "measure_files", "write_replaygain"])
@pytest.mark.parametrize("failure", ["none", "raises"])
def test_loudness_failures_never_fail_the_job(session, tmp_path, failing, failure):
    audio = FakeAudio()
    metadata = FakeMetadata(release=FakeRelease(id=99))
    error = RuntimeError("ffmpeg exploded")
    if failing == "measure_ranges":
        audio.range_loudness = error if failure == "raises" else None
    elif failing == "measure_file":
        audio.file_loudness = error if failure == "raises" else None
    elif failing == "measure_files":
        audio.album_loudness = error if failure == "raises" else None
    elif failure == "none":
        metadata.replaygain_ok = False
    else:
        metadata.replaygain_error = error
    _, _, events = run_loudness(session, tmp_path, audio, metadata, album_gain=True)
    assert session.state == SessionState.COMPLETE and events[-1].phase == "complete"
    warnings = [m for m in messages_of(events) if m.startswith("Warning:")]
    assert warnings, "the failure must be reported"
    if failing == "measure_ranges":
        assert "album gain skipped" in warnings[0] and audio.extract_kwargs[0]["gain_db"] is None


def test_missing_track_measurement_is_named_in_the_message(session, tmp_path):
    audio = FakeAudio()
    audio.file_loudness = lambda path: None if Path(path).name.startswith("A1") else Loudness(-20.0, -3.0)
    _, metadata, events = run_loudness(session, tmp_path, audio)
    message = [m for m in messages_of(events) if "ReplayGain" in m and m.startswith("Warning:")]
    assert message == ["Warning: ReplayGain track tags missing for 1 of 2 files"]
    first, second = metadata.replaygain_calls
    assert first[1] is None and first[3] is not None, "album tags only for the unmeasured file"
    assert second[1] is not None


def test_failed_album_measurement_says_album_tags_were_skipped(session, tmp_path):
    audio = FakeAudio()
    audio.album_loudness = None
    _, metadata, events = run_loudness(session, tmp_path, audio)
    message = [m for m in messages_of(events) if "ReplayGain" in m and "written" not in m and m.startswith("Warning:")]
    assert message == ["Warning: ReplayGain album tags skipped (album loudness could not be measured)"]
    assert all(call[3] is None and call[1] is not None for call in metadata.replaygain_calls)
    assert not any("tags written" in m for m in messages_of(events))


def test_unwritable_tags_are_reported_with_a_count(session, tmp_path):
    metadata = FakeMetadata(release=FakeRelease(id=99))
    metadata.replaygain_error = OSError("read-only")
    _, _, events = run_loudness(session, tmp_path, metadata=metadata)
    assert "Warning: ReplayGain tags could not be written for 2 of 2 files" in messages_of(events)


def test_two_tracks_on_one_position_are_measured_and_tagged_once(session, tmp_path):
    session.set_mappings({1: "A1", 2: "A1"})  # both cuts land on the same output file
    audio, metadata, _ = run_loudness(session, tmp_path)
    assert len(audio.measured_files) == 1
    assert [len(paths) for paths in audio.measured_album_paths] == [1]
    assert len(metadata.replaygain_calls) == 1


def test_no_replaygain_when_the_spec_turns_it_off(session, tmp_path):
    audio, metadata, _ = run_loudness(session, tmp_path, replaygain=False)
    assert audio.measured_files == [] and metadata.replaygain_calls == []
