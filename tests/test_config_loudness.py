"""Persistence + validation of album_gain / replaygain via /api/config."""

import asyncio
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from backend import api
from backend.sessions import SessionStore
from config import Config

client = TestClient(api.app)


@pytest.fixture
def tmp_config(tmp_path, monkeypatch):
    cfg = Config(env_path=tmp_path / ".env", settings_path=tmp_path / "settings.json")
    monkeypatch.setattr(api, "config", cfg)
    return cfg


def test_defaults(tmp_config):
    assert tmp_config.album_gain is False
    assert tmp_config.replaygain is True
    body = client.get("/api/config").json()
    assert body["album_gain"] is False and body["replaygain"] is True


def test_put_get_and_persist(tmp_config, tmp_path):
    r = client.put("/api/config", json={"album_gain": True, "replaygain": False})
    assert r.status_code == 200
    assert r.json()["album_gain"] is True and r.json()["replaygain"] is False
    assert client.get("/api/config").json()["album_gain"] is True
    saved = json.loads((tmp_path / "settings.json").read_text())
    assert saved["ALBUM_GAIN"] is True and saved["REPLAYGAIN"] is False
    reloaded = Config(env_path=tmp_path / ".env", settings_path=tmp_path / "settings.json")
    assert reloaded.album_gain is True and reloaded.replaygain is False


def test_independent_of_other_fields(tmp_config):
    client.put("/api/config", json={"album_gain": True})
    client.put("/api/config", json={"declick": "medium"})
    body = client.get("/api/config").json()
    assert body["album_gain"] is True and body["declick"] == "medium"
    assert body["replaygain"] is True


def test_validation_rejects_non_bool(tmp_config):
    assert client.put("/api/config", json={"album_gain": "maybe"}).status_code == 422
    assert client.put("/api/config", json={"replaygain": [1]}).status_code == 422


def _spec_for(tmp_path, monkeypatch, **fields):
    store = SessionStore()
    monkeypatch.setattr(api, "session_store", store)
    source = tmp_path / "recording.wav"
    source.write_bytes(b"fake audio; the pipeline is stubbed")
    store.create("job", source, source.name, 120, source.stat().st_size)
    specs = []
    monkeypatch.setattr(api.pipeline, "run", lambda session, spec, *args: specs.append(spec))
    request = api.ProcessRequest(file_id="job", release_id=7, track_mapping=[], **fields)
    asyncio.run(api.process_file_background(request))
    return specs[0]


@pytest.mark.parametrize(
    "saved, fields, expected",
    [
        # A field the request leaves out follows the saved setting, like rumble_filter / declick.
        ((False, True), {}, (False, True)),
        ((True, False), {}, (True, False)),
        # A field the request sends wins over the saved setting.
        ((False, True), {"album_gain": True, "replaygain": False}, (True, False)),
        ((True, False), {"album_gain": False, "replaygain": True}, (False, True)),
        ((True, True), {"album_gain": False}, (False, True)),
    ],
)
def test_request_loudness_fields_fall_back_to_the_saved_setting(
    tmp_config, tmp_path, monkeypatch, saved, fields, expected
):
    tmp_config.album_gain, tmp_config.replaygain = saved
    spec = _spec_for(tmp_path, monkeypatch, **fields)
    assert (spec.album_gain, spec.replaygain) == expected


# --- warnings travel with the job -------------------------------------------------

def _run_job_emitting(tmp_path, monkeypatch, messages, fail=False):
    """Run process_file_background with a stub pipeline that emits ``messages`` as progress
    events then completes; return (session, broadcasts)."""
    from backend.sessions import ProgressEvent
    from backend.sessions.events import ProcessingRun
    from datetime import datetime

    store = SessionStore()
    monkeypatch.setattr(api, "session_store", store)
    source = tmp_path / "recording.wav"
    source.write_bytes(b"fake audio; the pipeline is stubbed")
    session = store.create("job", source, source.name, 120, source.stat().st_size)
    session.link_release(SimpleNamespace(id=7))
    session.set_boundaries([SimpleNamespace(number=1, start=0.0, end=60.0)])
    broadcasts = []

    async def capture(message):
        broadcasts.append(message)

    monkeypatch.setattr(api, "broadcast_message", capture)

    def stub_pipeline(session_, spec, release_id, audio, metadata, on_progress):
        session_.mark_processing(ProcessingRun(started_at=datetime.now()))
        for index, message in enumerate(messages):
            on_progress(ProgressEvent(phase="measuring_loudness", fraction=0.3 + index / 100, message=message))
            # The worker thread has returned from on_progress, but the event loop has not run
            # emit() yet (it is only scheduled): the job itself must already hold the warning.
            if message.startswith("Warning:"):
                assert message in api._serialize_job(session_)["warnings"]
        if fail:
            on_progress(ProgressEvent(phase="error", fraction=0.9, message="Processing failed: boom", error="boom"))
            session_.mark_failed("boom")
            raise RuntimeError("boom")
        session_.mark_complete(tmp_path, ["A1.flac"])
        # Same ordering as the real pipeline: complete is visible to a status poll right now,
        # before the loop has handled any scheduled progress event.
        job = api._serialize_job(session_)
        assert job["status"] == "complete"
        assert job["warnings"] == [m for m in dict.fromkeys(messages) if m.startswith("Warning:")]
        on_progress(ProgressEvent(phase="complete", fraction=1.0, message="Complete!"))

    monkeypatch.setattr(api.pipeline, "run", stub_pipeline)
    request = api.ProcessRequest(file_id="job", release_id=7, track_mapping=[])

    async def drive():
        await api.process_file_background(request)
        await asyncio.sleep(0.2)  # let the progress events scheduled from the worker thread run

    asyncio.run(drive())
    return session, broadcasts


def test_warnings_are_kept_on_the_job_and_sent_with_completion(tmp_config, tmp_path, monkeypatch):
    warning = "Warning: could not measure album loudness - album gain skipped"
    session, broadcasts = _run_job_emitting(
        tmp_path, monkeypatch, ["Measuring...", warning, warning, "Processing track 1/1..."]
    )
    assert api._serialize_job(session)["warnings"] == [warning], "kept once, though the next messages replaced it"
    complete = [m for m in broadcasts if m["type"] == "complete"][0]
    assert complete["warnings"] == [warning]


def test_status_endpoint_returns_the_warnings(tmp_config, tmp_path, monkeypatch):
    warning = "Warning: ReplayGain track tags missing for 1 of 6 files"
    _run_job_emitting(tmp_path, monkeypatch, [warning, "Processing track 1/1..."])
    body = client.get("/api/process/job").json()
    assert body["warnings"] == [warning] and body["status"] == "complete"


def test_job_without_warnings_returns_an_empty_list(tmp_config, tmp_path, monkeypatch):
    session, broadcasts = _run_job_emitting(tmp_path, monkeypatch, ["Processing track 1/1..."])
    assert api._serialize_job(session)["warnings"] == []
    assert [m for m in broadcasts if m["type"] == "complete"][0]["warnings"] == []


def test_failed_job_sends_its_warnings_with_the_error_broadcast(tmp_config, tmp_path, monkeypatch):
    warning = "Warning: ReplayGain album tags skipped (album loudness could not be measured)"
    session, broadcasts = _run_job_emitting(tmp_path, monkeypatch, [warning], fail=True)
    error = [m for m in broadcasts if m["type"] == "error"][0]
    assert error["warnings"] == [warning]
    assert api._serialize_job(session)["warnings"] == [warning]


def test_every_broadcast_and_the_job_carry_run_id_and_filename(tmp_config, tmp_path, monkeypatch):
    session, broadcasts = _run_job_emitting(tmp_path, monkeypatch, ["Warning: x", "Processing..."])
    job = api._serialize_job(session)
    assert job["run_id"] and job["filename"] == "recording.wav"
    for message in broadcasts:
        assert message["run_id"] == job["run_id"] and message["filename"] == "recording.wav", message


def test_a_second_run_gets_a_new_run_id(tmp_config, tmp_path, monkeypatch):
    first, _ = _run_job_emitting(tmp_path, monkeypatch, ["Warning: x"])
    second, _ = _run_job_emitting(tmp_path, monkeypatch, ["Warning: x"])
    assert api._serialize_job(first)["run_id"] != api._serialize_job(second)["run_id"]


def test_a_rerun_failing_before_it_starts_does_not_resend_the_previous_runs_warnings(
    tmp_config, tmp_path, monkeypatch
):
    """A second export of the same recording that fails before ``mark_processing`` (release fetch)
    must not broadcast the first run's ``run_id`` and warnings as its own: the tab that started it
    has just reset its dedupe record and would show them again."""
    from backend.sessions import ProgressEvent

    warning = "Warning: ReplayGain album tags skipped (album loudness could not be measured)"
    session, _ = _run_job_emitting(tmp_path, monkeypatch, [warning])
    first_run_id = api._serialize_job(session)["run_id"]
    broadcasts = []

    async def capture(message):
        broadcasts.append(message)

    monkeypatch.setattr(api, "broadcast_message", capture)

    def failing_before_start(session_, spec, release_id, audio, metadata, on_progress):
        on_progress(ProgressEvent(phase="fetching_release", fraction=0.2, message="Fetching release..."))
        on_progress(ProgressEvent(phase="error", fraction=0.2, message="Failed to fetch Discogs release", error="x"))
        raise RuntimeError("Discogs unreachable")

    monkeypatch.setattr(api.pipeline, "run", failing_before_start)

    async def drive():
        await api.process_file_background(api.ProcessRequest(file_id="job", release_id=7, track_mapping=[]))
        await asyncio.sleep(0.2)

    asyncio.run(drive())
    assert broadcasts, "the failed re-run is broadcast"
    for message in broadcasts:
        assert message["run_id"] != first_run_id and message["warnings"] == [], message
    assert session.last_run.run_id == first_run_id and session.last_run.warnings == [warning], \
        "the first run's record is left as it was"
