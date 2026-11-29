"""Every Discogs request carries a timeout (offline: ``requests.request`` is faked, never the network)."""

from __future__ import annotations

import json
import logging

import discogs_client
import pytest
import requests
from fastapi.testclient import TestClient

import backend.api as api
import metadata_handler as mh
from metadata_handler import MetadataHandler, TimeoutRequestsFetcher, make_discogs_client

EXPECTED_TIMEOUT = (10, 30)  # literal on purpose: the constants must not be able to change it silently


class FakeResponse:
    """The two attributes the fetcher reads from a ``requests`` response."""

    def __init__(self, payload, status_code=200):
        self.content = json.dumps(payload).encode()
        self.status_code = status_code


class RequestRecorder:
    """Stands in for ``requests.request``: records every call, then answers or raises."""

    def __init__(self, response=None, error=None):
        self.response = response
        self.error = error
        self.calls = []

    def __call__(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        if self.error is not None:
            raise self.error
        return self.response


def patch_requests(monkeypatch, **kwargs):
    recorder = RequestRecorder(**kwargs)
    monkeypatch.setattr(mh.requests, "request", recorder)
    return recorder


def fast_handler():
    handler = MetadataHandler("tok", "ua")
    handler.min_request_interval = 0
    return handler


def test_client_uses_the_timeout_fetcher_and_passes_the_request_through(monkeypatch):
    recorder = patch_requests(monkeypatch, response=FakeResponse({"ok": 1}, 201))
    client = make_discogs_client("ua", "tok")
    assert isinstance(client._fetcher, TimeoutRequestsFetcher)
    content, status = client._fetcher.fetch(client, "POST", "https://x/y", data="d", headers={"h": "1"})
    assert (json.loads(content), status) == ({"ok": 1}, 201)
    assert recorder.calls == [(
        "POST", "https://x/y",
        {"params": {"token": "tok"}, "data": "d", "headers": {"h": "1"}, "timeout": EXPECTED_TIMEOUT},
    )]


def test_no_token_sends_no_params_but_keeps_the_timeout(monkeypatch):
    recorder = patch_requests(monkeypatch, response=FakeResponse({}))
    client = make_discogs_client("ua", None)
    client._fetcher.fetch(client, "GET", "https://x/y")
    (_, _, kwargs), = recorder.calls
    assert kwargs["params"] is None and kwargs["timeout"] == EXPECTED_TIMEOUT


def test_empty_token_is_sent_like_the_library_does(monkeypatch):
    # discogs_client picks its token fetcher whenever user_token is not None, so "" goes out as ?token=
    recorder = patch_requests(monkeypatch, response=FakeResponse({}))
    client = make_discogs_client("ua", "")
    client._fetcher.fetch(client, "GET", "https://x/y")
    (_, _, kwargs), = recorder.calls
    assert kwargs["params"] == {"token": ""} and kwargs["timeout"] == EXPECTED_TIMEOUT


def test_handler_and_reinitialize_both_install_the_fetcher():
    handler = MetadataHandler("tok", "ua")
    assert isinstance(handler.client._fetcher, TimeoutRequestsFetcher)
    handler.client = None
    handler.reinitialize("tok2", "ua2")
    assert isinstance(handler.client._fetcher, TimeoutRequestsFetcher)
    assert handler.client._fetcher.user_token == "tok2"


def test_lazy_library_fetch_goes_through_the_timeout(monkeypatch):
    recorder = patch_requests(monkeypatch, response=FakeResponse({"id": 1, "title": "Album"}))
    assert fast_handler().client.release(1).title == "Album"
    assert recorder.calls and all(kw["timeout"] == EXPECTED_TIMEOUT for _, _, kw in recorder.calls)


def test_timeout_surfaces_like_any_connection_failure(monkeypatch):
    patch_requests(monkeypatch, error=requests.exceptions.Timeout("stalled"))
    handler = fast_handler()
    with pytest.raises(requests.exceptions.Timeout):
        handler.search_basic("q")
    assert handler.get_release_by_id(1) is None


def test_search_endpoint_answers_a_timeout_like_a_connection_error(monkeypatch):
    patch_requests(monkeypatch, error=requests.exceptions.Timeout("stalled"))
    monkeypatch.setattr(api, "metadata_handler", fast_handler())
    with TestClient(api.app) as client:
        timed_out = client.post("/api/search", json={"query": "q"})
        monkeypatch.setattr(mh.requests, "request", RequestRecorder(error=requests.exceptions.ConnectionError("down")))
        refused = client.post("/api/search", json={"query": "q"})
    assert timed_out.status_code == refused.status_code == 500


def test_donor_lookup_answers_502_and_caches_nothing(monkeypatch):
    patch_requests(monkeypatch, error=requests.exceptions.Timeout("stalled"))
    handler = fast_handler()
    monkeypatch.setattr(api, "metadata_handler", handler)
    with TestClient(api.app) as client:
        assert client.get("/api/release/5/length-donors").status_code == 502
    assert handler._donor_cache == {}


def post_setup_token(monkeypatch, recorder_kwargs):
    recorder = patch_requests(monkeypatch, **recorder_kwargs)
    with TestClient(api.app) as client:
        response = client.post("/api/setup/discogs-token", json={"token": "tok", "user_agent": "ua"})
    return recorder, response


def test_setup_token_check_uses_the_timeout(monkeypatch):
    recorder, response = post_setup_token(monkeypatch, {"error": requests.exceptions.Timeout("stalled")})
    assert response.status_code == 400 and "Invalid Discogs token" in response.json()["detail"]
    assert recorder.calls and recorder.calls[0][2]["timeout"] == EXPECTED_TIMEOUT


def test_client_without_a_fetcher_is_returned_unchanged_with_a_warning(monkeypatch, caplog):
    class StubClient:
        def __init__(self, user_agent, user_token=None):
            self.user_agent = user_agent

    monkeypatch.setattr(discogs_client, "Client", StubClient)
    with caplog.at_level(logging.WARNING, logger=mh.logger.name):
        client = make_discogs_client("ua", "tok")
    assert isinstance(client, StubClient) and not hasattr(client, "_fetcher")
    assert any("timeout" in r.getMessage() for r in caplog.records)


def test_status_connection_check_uses_the_timeout(monkeypatch):
    from config import Config

    recorder = patch_requests(monkeypatch, response=FakeResponse({"username": "someone"}))
    config = Config.__new__(Config)
    config.discogs_user_agent, config.discogs_token = "ua", "tok"
    assert config.test_discogs_connection() == (True, "Connected as: someone")
    assert recorder.calls and recorder.calls[0][2]["timeout"] == EXPECTED_TIMEOUT


def test_setup_token_check_runs_off_the_event_loop(monkeypatch):
    # identity() can block for the whole timeout; it must go through asyncio.to_thread.
    patch_requests(monkeypatch, error=requests.exceptions.Timeout("stalled"))
    dispatched = []
    real_to_thread = api.asyncio.to_thread

    async def spy(function, *args, **kwargs):
        dispatched.append(function.__name__)
        return await real_to_thread(function, *args, **kwargs)

    monkeypatch.setattr(api.asyncio, "to_thread", spy)
    with TestClient(api.app) as client:
        response = client.post("/api/setup/discogs-token", json={"token": "tok", "user_agent": "ua"})
    assert response.status_code == 400 and "Invalid Discogs token" in response.json()["detail"]
    assert "identity" in dispatched


def test_setup_token_check_success_path_is_unchanged(monkeypatch):
    patch_requests(monkeypatch, response=FakeResponse({"username": "someone"}))
    monkeypatch.setattr(api.config, "save_token", lambda token, agent: True)
    monkeypatch.setattr(api.config, "reload", lambda: None)
    monkeypatch.setattr(api, "metadata_handler", type("H", (), {"reinitialize": lambda *a: None})())
    with TestClient(api.app) as client:
        response = client.post("/api/setup/discogs-token", json={"token": "tok", "user_agent": "ua"})
    assert response.status_code == 200
