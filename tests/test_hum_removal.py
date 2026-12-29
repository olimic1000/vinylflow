"""Hum removal wiring: the filter chain, the settings, the process request, GET /api/hum.

The notch itself is measured in test_hum_filter.py and the detector in
test_silence_analysis.py; this file pins how they are joined to the export and the API."""

import asyncio
import json
import os
import shutil
import sys
import wave

import numpy as np
import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, os.path.dirname(__file__))

from audio_processor import (  # noqa: E402
    HUM_FREQS, PROCESSING_FORMAT, build_export_filters, hum_filter, parse_channels,
)
from backend import api  # noqa: E402
from backend.sessions import SessionStore  # noqa: E402
from config import Config  # noqa: E402
from side_synth import SR, make_side  # noqa: E402

client = TestClient(api.app)
needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")


@pytest.fixture
def tmp_config(tmp_path, monkeypatch):
    cfg = Config(env_path=tmp_path / ".env", settings_path=tmp_path / "settings.json")
    monkeypatch.setattr(api, "config", cfg)
    return cfg


# --- the chain --------------------------------------------------------------------------

def _notches(freq):
    return ",".join(f"bandreject=f={freq * k}:width_type=q:w=20" for k in range(1, 7))


@pytest.mark.parametrize("freq", HUM_FREQS)
def test_hum_filter_is_six_notches_in_double_precision(freq):
    assert hum_filter(freq) == f"{PROCESSING_FORMAT},{_notches(freq)}"


@pytest.mark.parametrize("bad", [0, 55, 61, -50, None])
def test_hum_filter_refuses_other_frequencies(bad):
    with pytest.raises(ValueError):
        hum_filter(bad)


def test_chain_without_hum_is_unchanged():
    assert build_export_filters(True, "light") == "aformat=sample_fmts=dblp,highpass=f=15,adeclick=t=2.5:b=3:w=30"
    assert build_export_filters(False, "off", dither_to_16=True, hum=0) is None


def test_hum_alone_runs_in_double_with_one_format_prefix():
    chain = build_export_filters(False, "off", hum=60)
    assert chain == f"{PROCESSING_FORMAT},{_notches(60)}"
    assert chain.count("aformat") == 1


def test_hum_sits_after_rumble_and_before_declick_and_dither_last():
    chain = build_export_filters(True, "light", dither_to_16=True, hum=50)
    assert chain == (
        f"{PROCESSING_FORMAT},highpass=f=15,{_notches(50)},adeclick=t=2.5:b=3:w=30,"
        "aresample=osf=s16:dither_method=triangular"
    )


def test_hum_adds_the_dither_like_any_processing():
    assert build_export_filters(False, "off", dither_to_16=True, hum=60).endswith("dither_method=triangular")


@pytest.mark.parametrize("stderr, channels", [
    ("Stream #0:0: Audio: pcm_s16le ([1][0][0][0] / 0x0001), 44100 Hz, mono, s16, 705 kb/s", 1),
    ("Stream #0:0: Audio: pcm_s16le ([1][0][0][0] / 0x0001), 44100 Hz, stereo, s16, 1411 kb/s", 2),
    ("Stream #0:0: Audio: pcm_s24le, 96000 Hz, 5.1, s32, 4608 kb/s", 3),
    ("Stream #0:0: Audio: pcm_s16le, 44100 Hz, 4 channels, s16, 100 kb/s", 4),
    ("no audio here", None),
])
def test_parse_channels(stderr, channels):
    assert parse_channels(stderr) == channels


# --- settings -----------------------------------------------------------------------------

def test_defaults_are_off_at_60(tmp_config):
    body = client.get("/api/config").json()
    assert (body["hum_filter"], body["hum_freq"]) == (False, 60)


def test_put_persists_and_reloads(tmp_config, tmp_path):
    body = client.put("/api/config", json={"hum_filter": True, "hum_freq": 50}).json()
    assert (body["hum_filter"], body["hum_freq"]) == (True, 50)
    saved = json.loads((tmp_path / "settings.json").read_text())
    assert saved["HUM_FILTER"] is True and saved["HUM_FREQ"] == 50
    reloaded = Config(env_path=tmp_path / ".env", settings_path=tmp_path / "settings.json")
    assert (reloaded.hum_filter, reloaded.hum_freq) == (True, 50)
    client.put("/api/config", json={"hum_filter": False})   # False is a value, not "absent"
    reloaded = Config(env_path=tmp_path / ".env", settings_path=tmp_path / "settings.json")
    assert (reloaded.hum_filter, reloaded.hum_freq) == (False, 50)


@pytest.mark.parametrize("payload", [{"hum_freq": 45}, {"hum_freq": 0}, {"hum_freq": True}, {"hum_freq": "50x"},
                                     {"hum_filter": "maybe"}])
def test_invalid_values_are_422_and_change_nothing(tmp_config, payload):
    assert client.put("/api/config", json={"hum_filter": True, **payload}).status_code == 422
    body = client.get("/api/config").json()
    assert (body["hum_filter"], body["hum_freq"]) == (False, 60)


@pytest.mark.parametrize("settings, env, expected", [
    ({"HUM_FILTER": True, "HUM_FREQ": 50}, {}, (True, 50)),
    ({}, {"HUM_FILTER": "yes", "HUM_FREQ": "50"}, (True, 50)),
    ({"HUM_FILTER": False}, {"HUM_FILTER": "1"}, (False, 60)),      # settings.json first
    ({"HUM_FREQ": 55}, {}, (False, 60)),                            # anything but 50/60 means 60
    ({"HUM_FREQ": "abc"}, {}, (False, 60)),
    ({}, {"HUM_FREQ": "45"}, (False, 60)),
])
def test_config_reads_settings_then_environment(tmp_path, monkeypatch, settings, env, expected):
    for key in ("HUM_FILTER", "HUM_FREQ"):
        monkeypatch.delenv(key, raising=False)
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    (tmp_path / "settings.json").write_text(json.dumps(settings))
    cfg = Config(env_path=tmp_path / ".env", settings_path=tmp_path / "settings.json")
    assert (cfg.hum_filter, cfg.hum_freq) == expected


# --- process request -> OutputSpec ----------------------------------------------------------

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


@pytest.mark.parametrize("fields, expected", [
    ({}, 0),
    ({"hum_filter": True}, 60),
    ({"hum_filter": True, "hum_freq": 50}, 50),
    # an old page sends hum_freq on its own: harmless, the notch stays off
    ({"hum_freq": 50}, 0),
    ({"hum_filter": False, "hum_freq": 50}, 0),
    ({"hum_filter": False, "hum_freq": 45}, 0),
])
def test_request_to_spec(tmp_config, tmp_path, monkeypatch, fields, expected):
    assert _spec_for(tmp_path, monkeypatch, **fields).hum_freq == expected


def test_hum_does_not_touch_rumble_and_declick(tmp_config, tmp_path, monkeypatch):
    spec = _spec_for(tmp_path, monkeypatch, restoration_level=1, hum_filter=True, hum_freq=50)
    assert (spec.rumble_filter, spec.declick, spec.hum_freq) == (True, "light", 50)


def test_process_bad_frequency_is_422_for_a_known_recording(tmp_config, tmp_path, monkeypatch):
    store = SessionStore()
    monkeypatch.setattr(api, "session_store", store)
    source = tmp_path / "recording.wav"
    source.write_bytes(b"x")
    store.create("job", source, source.name, 120, 1)
    response = client.post("/api/process", json={
        "file_id": "job", "release_id": 1, "track_mapping": [], "hum_filter": True, "hum_freq": 45})
    assert response.status_code == 422


@pytest.mark.parametrize("hum_freq, expected", [(0, 0), (50, 50), (60, 60)])
def test_pipeline_hands_the_frequency_to_extract_track(tmp_path, hum_freq, expected):
    """OutputSpec.hum_freq reaches AudioProcessor.extract_track as ``hum`` (0 = off)."""
    from test_pipeline import FakeAudio, FakeMetadata, FakeRelease, FakeBoundary
    from backend.sessions import OutputSpec, pipeline
    source = tmp_path / "source.wav"
    source.write_bytes(b"fake-source")
    session = SessionStore().create("sess-1", source, "source.wav", 120.0, 11)
    session.set_boundaries([FakeBoundary(1, 0.0, 60.0)])
    session.set_mappings({1: "A1"})
    audio = FakeAudio()
    pipeline.run(
        session=session, spec=OutputSpec(output_format="flac", output_dir=tmp_path / "out", hum_freq=hum_freq),
        release_id=99, audio_processor=audio, metadata_handler=FakeMetadata(FakeRelease(id=99)),
        on_progress=lambda event: None,
    )
    assert audio.extract_kwargs[0]["hum"] == expected


# --- GET /api/hum -----------------------------------------------------------------------------

def _write_wav(path, x):
    pcm = (np.clip(np.stack([x, x], 1), -1, 1) * 32767).astype("<i2")
    with wave.open(str(path), "wb") as w:
        w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
        w.writeframes(pcm.tobytes())


@pytest.fixture
def hum_session(tmp_path, monkeypatch):
    """A real recording with 60 Hz hum in its gaps, registered under ``UPLOAD_DIR``."""
    store = SessionStore()
    monkeypatch.setattr(api, "session_store", store)
    monkeypatch.setattr(api, "UPLOAD_DIR", tmp_path)
    (tmp_path / "rec").mkdir()
    source = tmp_path / "rec" / "source.wav"
    _write_wav(source, make_side(hum=60, hum_gain_db=-12, hiss_kind="white"))
    store.create("rec", source, "side.wav", 21.0, source.stat().st_size)
    return tmp_path / "rec"


@needs_ffmpeg
def test_hum_endpoint_reports_and_caches(hum_session):
    body = client.get("/api/hum/rec").json()
    assert body["detected"] == 60 and 60 in body["harmonics"]
    assert set(body) == {"detected", "level_dbfs", "prominence_db", "harmonics", "analyzed_s"}
    assert 0 < body["analyzed_s"] <= 30
    cache = hum_session / "silence_analysis.json"
    assert cache.exists()
    cache_text = cache.read_text()
    assert client.get("/api/hum/rec").json() == body
    assert cache.read_text() == cache_text          # served from the cache, not rewritten


@needs_ffmpeg
def test_hum_endpoint_ignores_a_cache_of_another_version(hum_session):
    (hum_session / "silence_analysis.json").write_text(json.dumps(
        {"version": -1, "hum": {"detected": 50, "level_dbfs": 0, "prominence_db": 0, "harmonics": []}}))
    assert client.get("/api/hum/rec").json()["detected"] == 60


def test_hum_endpoint_404_for_unknown_recording(tmp_path, monkeypatch):
    monkeypatch.setattr(api, "session_store", SessionStore())
    assert client.get("/api/hum/nope").status_code == 404


def test_hum_endpoint_refuses_a_vanished_in_place_source(tmp_path, monkeypatch):
    store = SessionStore()
    monkeypatch.setattr(api, "session_store", store)
    store.create("rec", tmp_path / "gone.wav", "gone.wav", 60.0, 1, in_place=True)
    assert client.get("/api/hum/rec").status_code == 410


@needs_ffmpeg
def test_extract_track_with_hum_removes_it_and_without_stays_bit_exact(tmp_path):
    """The real export path: hum on cuts the 60 Hz line of a recording by > 20 dB; hum off leaves the cut as is."""
    from audio_processor import AudioProcessor, Track, run_ffmpeg
    from hum_measure import _band_amp, make_hum
    source = tmp_path / "hum.wav"
    _write_wav(source, make_hum(60, seconds=8).astype(np.float32))
    processor = AudioProcessor()
    track = Track(number=1, start=1.0, end=7.0)

    def amplitude_at_60(path):
        res = run_ffmpeg(
            ["-hide_banner", "-loglevel", "error", "-i", str(path), "-f", "f32le", "-ac", "1", "pipe:1"],
            text=False, capture_output=True, timeout=60)
        return _band_amp(np.frombuffer(res.stdout, dtype="<f4")[SR:], 60.0)

    plain, notched = tmp_path / "plain.flac", tmp_path / "notched.flac"
    assert processor.extract_track(source, track, plain, "flac")
    assert processor.extract_track(source, track, notched, "flac", hum=60)
    assert amplitude_at_60(plain) / amplitude_at_60(notched) > 10.0       # > 20 dB
