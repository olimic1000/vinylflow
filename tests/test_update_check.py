"""New-version check (update_check.py), its settings and ``GET /api/update-check``. Offline: GitHub is a fake."""

import json

import pytest
from fastapi.testclient import TestClient

import update_check
from backend import api
from config import Config
from scripts import check_release_version
from update_check import UpdateChecker, desktop_asset_name, is_newer, parse_version
from version import __version__

MAC_ZIP = "VinylFlow-macos-unsigned.zip"


class FakeResponse:
    def __init__(self, status_code=200, data=None):
        self.status_code = status_code
        self._data = data

    def json(self):
        if isinstance(self._data, Exception):
            raise self._data
        return self._data


class FakeGitHub:
    def __init__(self, response):
        self.response = response
        self.calls = []

    def __call__(self, url, headers=None, timeout=None):
        self.calls.append((url, headers, timeout))
        if isinstance(self.response, Exception):
            raise self.response
        return self.response


def release(tag="v0.2.0-beta17", assets=(MAC_ZIP,), html_url=None):
    return {
        "tag_name": tag,
        "html_url": html_url or f"https://github.com/olimic1000/vinylflow/releases/tag/{tag}",
        "assets": [{"name": n} for n in assets],
    }


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


# --- versions ----------------------------------------------------------------------------------

def test_this_build_has_a_parseable_version():
    assert parse_version(__version__) is not None


@pytest.mark.parametrize("older, newer", [
    ("0.2.0-beta16", "v0.2.0-beta17"),
    ("0.2.0-beta9", "0.2.0-beta10"),        # numeric, not string, order
    ("0.2.0-beta16", "0.2.0-rc1"),
    ("0.2.0-rc.2", "0.2.0"),                # a final release beats its pre-releases
    ("0.2.0", "0.2.1-beta1"),
    ("0.9.9", "1.0.0-alpha1"),
])
def test_version_order(older, newer):
    assert is_newer(newer, older)
    assert not is_newer(older, newer)


@pytest.mark.parametrize("tag", ["", "latest", "v0.2", "0.2.0-beta", "0.2.0-gamma1", None, 17])
def test_odd_tags_never_count_as_newer(tag):
    assert parse_version(tag) is None
    assert not is_newer(tag, "0.2.0-beta16")


def test_same_version_is_not_newer():
    assert not is_newer("v0.2.0-beta16", "0.2.0-beta16")


def test_desktop_asset_per_platform():
    assert desktop_asset_name(True, "darwin", "arm64") == MAC_ZIP
    assert desktop_asset_name(True, "darwin", "x86_64") == "VinylFlow-macos-intel-unsigned.zip"
    assert desktop_asset_name(True, "win32", "AMD64") == "VinylFlow-windows-unsigned.zip"
    assert desktop_asset_name(False, "darwin", "arm64") is None   # source / Docker
    assert desktop_asset_name(True, "linux", "x86_64") is None


# --- checker -----------------------------------------------------------------------------------

def test_newer_desktop_release_points_to_the_install_page():
    gh = FakeGitHub(FakeResponse(data=release()))
    result = UpdateChecker("0.2.0-beta16", MAC_ZIP, http_get=gh).check()
    assert result == {
        "status": "available", "current": "0.2.0-beta16", "desktop": True, "latest": "0.2.0-beta17",
        "release_url": "https://github.com/olimic1000/vinylflow/releases/tag/v0.2.0-beta17",
        "download_url": update_check.INSTALL_PAGE,
    }
    url, headers, timeout = gh.calls[0]
    assert url == update_check.LATEST_RELEASE_API
    assert headers["User-Agent"].startswith("VinylFlow/")
    assert timeout == update_check.HTTP_TIMEOUT_S


def test_desktop_waits_for_its_own_download():
    """A release goes up before its builds finish: no banner until this platform's zip is there."""
    gh = FakeGitHub(FakeResponse(data=release(assets=["VinylFlow-windows-unsigned.zip"])))
    result = UpdateChecker("0.2.0-beta16", MAC_ZIP, http_get=gh).check()
    assert result["status"] == "current"
    assert result["latest"] == "0.2.0-beta17"


def test_source_install_needs_no_asset_and_links_the_update_help():
    gh = FakeGitHub(FakeResponse(data=release(assets=[])))
    result = UpdateChecker("0.2.0-beta16", None, http_get=gh).check()
    assert result["status"] == "available"
    assert result["desktop"] is False
    assert result["download_url"] == update_check.SOURCE_UPDATE_HELP


def test_up_to_date_and_older_latest_are_current():
    for tag in ("v0.2.0-beta16", "v0.2.0-beta15"):
        gh = FakeGitHub(FakeResponse(data=release(tag=tag)))
        assert UpdateChecker("0.2.0-beta16", MAC_ZIP, http_get=gh).check()["status"] == "current"


def test_foreign_release_url_is_replaced():
    gh = FakeGitHub(FakeResponse(data=release(html_url="https://evil.example/download")))
    result = UpdateChecker("0.2.0-beta16", None, http_get=gh).check()
    assert result["release_url"] == update_check.RELEASES_PAGE


@pytest.mark.parametrize("response", [
    ConnectionError("offline"),
    FakeResponse(403, {"message": "rate limited"}),
    FakeResponse(404, {}),
    FakeResponse(200, ValueError("not json")),
    FakeResponse(200, {"tag_name": "nightly"}),
    FakeResponse(200, ["not", "a", "dict"]),
])
def test_failures_are_error_and_quiet(response):
    result = UpdateChecker("0.2.0-beta16", MAC_ZIP, http_get=FakeGitHub(response)).check()
    assert result == {"status": "error", "current": "0.2.0-beta16", "desktop": True}


def test_answer_is_cached_then_refreshed():
    clock = Clock()
    gh = FakeGitHub(FakeResponse(data=release()))
    checker = UpdateChecker("0.2.0-beta16", MAC_ZIP, http_get=gh, clock=clock)
    checker.check()
    clock.now += update_check.CACHE_TTL_S - 1
    checker.check()
    assert len(gh.calls) == 1
    clock.now += 2
    checker.check()
    assert len(gh.calls) == 2


def test_error_is_retried_sooner():
    clock = Clock()
    gh = FakeGitHub(ConnectionError("offline"))
    checker = UpdateChecker("0.2.0-beta16", MAC_ZIP, http_get=gh, clock=clock)
    checker.check()
    clock.now += update_check.ERROR_RETRY_S - 1
    checker.check()
    assert len(gh.calls) == 1
    clock.now += 2
    gh.response = FakeResponse(data=release())
    assert checker.check()["status"] == "available"
    assert len(gh.calls) == 2


# --- settings and endpoint ---------------------------------------------------------------------

def load(settings_path):
    return Config(env_path=settings_path.parent / "no.env", settings_path=settings_path)


def test_check_on_by_default_and_choices_survive_a_restart(tmp_path, monkeypatch):
    monkeypatch.delenv("CHECK_UPDATES", raising=False)
    path = tmp_path / "settings.json"
    cfg = load(path)
    assert cfg.check_updates is True
    assert cfg.dismissed_update is None
    assert cfg.save_check_updates(False) and cfg.save_dismissed_update("0.2.0-beta17")
    assert json.loads(path.read_text())["CHECK_UPDATES"] is False
    again = load(path)
    assert again.check_updates is False
    assert again.dismissed_update == "0.2.0-beta17"


def test_env_var_turns_it_off(tmp_path, monkeypatch):
    monkeypatch.setenv("CHECK_UPDATES", "false")
    assert load(tmp_path / "settings.json").check_updates is False


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.delenv("CHECK_UPDATES", raising=False)
    monkeypatch.setattr(api, "config", load(tmp_path / "settings.json"))
    return TestClient(api.app)


def test_endpoint_disabled_makes_no_request(client, monkeypatch):
    gh = FakeGitHub(FakeResponse(data=release()))
    monkeypatch.setattr(api, "update_checker", UpdateChecker("0.2.0-beta16", MAC_ZIP, http_get=gh))
    client.put("/api/config", json={"check_updates": False})
    assert client.get("/api/update-check").json() == {"status": "disabled", "current": "0.2.0-beta16", "desktop": True}
    assert gh.calls == []


def test_endpoint_reports_a_newer_release(client, monkeypatch):
    gh = FakeGitHub(FakeResponse(data=release()))
    monkeypatch.setattr(api, "update_checker", UpdateChecker("0.2.0-beta16", MAC_ZIP, http_get=gh))
    reply = client.get("/api/update-check").json()
    assert reply["status"] == "available" and reply["latest"] == "0.2.0-beta17"


def test_config_endpoint_saves_both_settings(client):
    assert client.get("/api/config").json()["check_updates"] is True
    reply = client.put("/api/config", json={"check_updates": False, "dismissed_update": "0.2.0-beta17"}).json()
    assert reply["check_updates"] is False
    assert reply["dismissed_update"] == "0.2.0-beta17"


@pytest.mark.parametrize("bad", ["soon", "", "0.2.0-beta17" + "1" * 30])
def test_config_endpoint_refuses_a_non_version(client, bad):
    assert client.put("/api/config", json={"dismissed_update": bad}).status_code == 422
    assert client.get("/api/config").json()["dismissed_update"] is None


# --- release guard -----------------------------------------------------------------------------

def test_release_guard(capsys):
    assert check_release_version.main(["x", f"v{__version__}"]) == 0
    assert check_release_version.main(["x", "v99.0.0"]) == 1
    assert check_release_version.main(["x", "nightly"]) == 1
    assert check_release_version.main(["x"]) == 2
