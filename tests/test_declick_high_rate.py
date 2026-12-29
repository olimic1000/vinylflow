"""Above 48 kHz, Medium/Strong click removal runs as Light, and the extract timeout scales.

See the measurement note above ``DECLICK_PRESETS`` in audio_processor.py.
"""

import shutil
import subprocess
import uuid

import pytest
from fastapi.testclient import TestClient

import audio_processor
import backend.api as api
import click_detection
from audio_processor import (
    DECLICK_PRESETS,
    EXTRACT_TIMEOUT_MIN_S,
    AudioProcessor,
    Track,
    effective_declick,
    extract_timeout_s,
    run_ffmpeg,
)
from backend.api import app, session_store

needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")


@pytest.mark.parametrize("rate", [44100, 48000])
@pytest.mark.parametrize("level", ["off", "light", "medium", "strong"])
def test_rates_up_to_48k_keep_the_chosen_strength(level, rate):
    assert effective_declick(level, rate) == level


@pytest.mark.parametrize("rate", [88200, 96000, 192000])
def test_medium_and_strong_run_as_light_above_48k(rate):
    assert effective_declick("medium", rate) == "light"
    assert effective_declick("strong", rate) == "light"
    assert effective_declick("light", rate) == "light"
    assert effective_declick("off", rate) == "off"


@pytest.mark.parametrize("level", ["off", "light", "medium", "strong"])
def test_unknown_rate_changes_nothing(level):
    assert effective_declick(level, None) == level


def test_timeout_has_a_floor_and_grows_with_duration_and_rate():
    assert extract_timeout_s(20, 44100) == EXTRACT_TIMEOUT_MIN_S == 600
    assert extract_timeout_s(20, None) == EXTRACT_TIMEOUT_MIN_S
    assert extract_timeout_s(1200, 44100) == 4800
    assert extract_timeout_s(1200, 48000) == 4800
    assert extract_timeout_s(1200, 96000) == pytest.approx(9600)
    assert extract_timeout_s(1200, 96000) > extract_timeout_s(900, 96000)
    assert extract_timeout_s(1200, None) == 4800


def _make_wav(path, rate, seconds=4):
    run_ffmpeg(
        ["-y", "-f", "lavfi", "-i", f"anoisesrc=d={seconds}:c=pink:r={rate}:a=0.3:seed=7",
         "-ac", "2", "-c:a", "pcm_s16le", str(path)],
        capture_output=True, check=True,
    )
    return path


@pytest.fixture
def ffmpeg_calls(monkeypatch):
    """Record every ffmpeg call extract_track makes, delegating to the real binary.

    The real call gets at least 120 s: tests may lower the timeout floor to see the scaled
    value, and that value must not become a wall-clock limit on a loaded CI runner."""
    calls = []
    real = audio_processor.run_ffmpeg

    def spy(args, **kwargs):
        calls.append((list(args), kwargs))
        return real(args, **{**kwargs, "timeout": max(kwargs.get("timeout") or 0, 120)})

    monkeypatch.setattr(audio_processor, "run_ffmpeg", spy)
    return calls


def _encode_call(calls):
    """The call that writes the track (the only one with ``-y``)."""
    return next(c for c in calls if "-y" in c[0])


@needs_ffmpeg
def test_strong_at_96k_runs_the_light_preset_with_a_scaled_timeout(tmp_path, ffmpeg_calls, monkeypatch):
    # Without the floor, a 2 s cut at 96 kHz gets 2 s x 4 x 2 (rate factor): shows the scaled value
    # really reaches ffmpeg (with the 600 s floor a fixed timeout would pass too).
    monkeypatch.setattr(audio_processor, "EXTRACT_TIMEOUT_MIN_S", 0)
    src = _make_wav(tmp_path / "hi.wav", 96000)
    out = tmp_path / "o.flac"
    assert AudioProcessor().extract_track(src, Track(1, 1.0, 3.0), out, "flac", declick="strong")
    args, kwargs = _encode_call(ffmpeg_calls)
    chain = args[args.index("-af") + 1]
    assert DECLICK_PRESETS["light"] in chain
    assert DECLICK_PRESETS["strong"] not in chain
    assert kwargs["timeout"] == pytest.approx(16.0)


@needs_ffmpeg
def test_strong_at_44k_keeps_the_strong_preset(tmp_path, ffmpeg_calls):
    src = _make_wav(tmp_path / "cd.wav", 44100)
    out = tmp_path / "o.flac"
    assert AudioProcessor().extract_track(src, Track(1, 1.0, 3.0), out, "flac", declick="strong")
    args, kwargs = _encode_call(ffmpeg_calls)
    assert DECLICK_PRESETS["strong"] in args[args.index("-af") + 1]
    assert kwargs["timeout"] == EXTRACT_TIMEOUT_MIN_S


@needs_ffmpeg
def test_a_timed_out_extraction_returns_false(tmp_path, monkeypatch):
    """The pipeline fails the job on False; a real timeout must produce it (subprocess.run
    kills ffmpeg and raises TimeoutExpired, which extract_track turns into False)."""
    src = _make_wav(tmp_path / "cd.wav", 44100)
    out = tmp_path / "o.flac"
    real = audio_processor.run_ffmpeg

    def time_out_on_encode(args, **kwargs):
        if "-y" in args:
            out.write_bytes(b"partial")   # what a killed ffmpeg leaves behind
            raise subprocess.TimeoutExpired(args, kwargs.get("timeout"))
        return real(args, **kwargs)

    monkeypatch.setattr(audio_processor, "run_ffmpeg", time_out_on_encode)
    assert AudioProcessor().extract_track(src, Track(1, 1.0, 3.0), out, "flac", declick="light") is False


# --- click scan: the effective strength is what is scanned, cached and reported -------------

@pytest.fixture
def session_at(tmp_path, monkeypatch):
    monkeypatch.setattr(api, "UPLOAD_DIR", tmp_path / "uploads")
    created = []

    def make(rate, seconds=24):
        source = _make_wav(tmp_path / f"s{rate}.wav", rate, seconds)
        file_id = str(uuid.uuid4())
        session_store.create(
            session_id=file_id, source_audio=source, source_filename="t.wav",
            source_duration=float(seconds), source_size=source.stat().st_size,
        )
        api.get_session_path(file_id).mkdir(parents=True, exist_ok=True)
        created.append(file_id)
        return file_id

    yield make
    for file_id in created:
        session_store.remove(file_id)


@pytest.fixture
def scan_calls(monkeypatch):
    """Replace the ffmpeg scan with a fake that only records the strength it was asked for."""
    calls = []

    def fake_scan(source, start, end, strength, *args, **kwargs):
        calls.append(strength)
        return [1.0, 2.0]

    monkeypatch.setattr(click_detection, "scan_clicks", fake_scan)
    return calls


def _wait(client, file_id, declick):
    import time
    for _ in range(100):
        body = client.get(f"/api/clicks/{file_id}", params={"declick": declick}).json()
        if body["status"] in ("done", "error"):
            return body
        time.sleep(0.05)
    raise AssertionError("scan did not finish")


@needs_ffmpeg
def test_click_scan_above_48k_runs_reports_and_caches_as_light(session_at, scan_calls):
    hi = session_at(96000)
    with TestClient(app) as client:
        started = client.post(f"/api/clicks/{hi}", json={"declick": "strong"}).json()
        assert started["strength"] == "light" and started["requested"] == "strong"
        done = _wait(client, hi, "strong")
        assert done["status"] == "done"
        assert done["strength"] == "light" and done["requested"] == "strong"
        assert scan_calls == ["light"]
        assert (api.get_session_path(hi) / "clicks_light.json").is_file()
        assert not (api.get_session_path(hi) / "clicks_strong.json").exists()
        # Panel Off scans at Medium, which is Light up here: the same cached result, no new scan.
        again = client.post(f"/api/clicks/{hi}", json={"declick": "off"}).json()
        assert again["status"] == "done" and again["strength"] == "light" and again["requested"] == "off"
        assert scan_calls == ["light"]


@needs_ffmpeg
def test_click_scan_at_44k_keeps_the_requested_strength(session_at, scan_calls):
    cd = session_at(44100)
    with TestClient(app) as client:
        client.post(f"/api/clicks/{cd}", json={"declick": "strong"})
        done = _wait(client, cd, "strong")
        assert done["strength"] == "strong" and scan_calls == ["strong"]
        assert (api.get_session_path(cd) / "clicks_strong.json").is_file()
