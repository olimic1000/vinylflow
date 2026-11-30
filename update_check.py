"""New-version check: compares this build's version with GitHub's latest release.

One GitHub request per ``CACHE_TTL_S`` at most; nothing is sent but the request itself (no id,
no settings). The caller decides whether to check at all (the ``check_updates`` setting).
"""

import logging
import platform
import re
import sys
import threading
import time
from typing import Callable, Optional

import requests

from version import __version__

logger = logging.getLogger(__name__)

GITHUB_REPO = "olimic1000/vinylflow"
LATEST_RELEASE_API = f"https://api.github.com/repos/{GITHUB_REPO}/releases/latest"
RELEASES_PAGE_PREFIX = f"https://github.com/{GITHUB_REPO}/releases/"
RELEASES_PAGE = RELEASES_PAGE_PREFIX + "latest"
INSTALL_PAGE = "https://vinylflow.app/install/"
# Docker and source installs update from git: the README says how
SOURCE_UPDATE_HELP = f"https://github.com/{GITHUB_REPO}#updating"

USER_AGENT = f"VinylFlow/{__version__} (https://github.com/{GITHUB_REPO})"
HTTP_TIMEOUT_S = 5.0
CACHE_TTL_S = 6 * 3600          # a found answer (newer or not)
ERROR_RETRY_S = 30 * 60         # a failed request is retried after this, not on every page load

STATUS_CURRENT = "current"
STATUS_AVAILABLE = "available"
STATUS_ERROR = "error"

# 0.2.0, v0.2.0-beta16, 1.0.0-rc.2 (alpha < beta < rc < final)
_VERSION_RE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)\.?(\d+))?$", re.IGNORECASE)
_STAGE_RANK = {"alpha": 0, "beta": 1, "rc": 2}
_FINAL_RANK = 3


def parse_version(text) -> Optional[tuple]:
    """A sortable key for a version or tag, None when it is not one of the forms above."""
    if not isinstance(text, str):
        return None
    m = _VERSION_RE.match(text.strip())
    if not m:
        return None
    major, minor, patch, stage, n = m.groups()
    if stage is None:
        return (int(major), int(minor), int(patch), _FINAL_RANK, 0)
    return (int(major), int(minor), int(patch), _STAGE_RANK[stage.lower()], int(n))


def is_newer(latest, current) -> bool:
    """True only when both parse and ``latest`` is strictly newer: an odd tag never nags."""
    a, b = parse_version(latest), parse_version(current)
    return a is not None and b is not None and a > b


def display_version(text: str) -> str:
    return text.strip()[1:] if text.strip()[:1] in ("v", "V") else text.strip()


def desktop_asset_name(frozen: bool, system: str, machine: str) -> Optional[str]:
    """The release zip this desktop build updates from; None for Docker / source runs."""
    if not frozen:
        return None
    if system == "win32":
        return "VinylFlow-windows-unsigned.zip"
    if system == "darwin":
        return "VinylFlow-macos-unsigned.zip" if machine == "arm64" else "VinylFlow-macos-intel-unsigned.zip"
    return None


def current_install() -> dict:
    frozen = bool(getattr(sys, "frozen", False))
    asset = desktop_asset_name(frozen, sys.platform, platform.machine())
    return {"desktop": asset is not None, "asset": asset}


class UpdateChecker:
    """Cached check. ``http_get`` and ``clock`` are injectable for tests."""

    def __init__(self, current: str = __version__, asset: Optional[str] = None,
                 http_get: Callable = requests.get, clock: Callable[[], float] = time.monotonic):
        self.current = current
        self.asset = asset
        self._http_get = http_get
        self._clock = clock
        self._lock = threading.Lock()   # around the cache only, never across HTTP
        self._cached: Optional[dict] = None
        self._expires = 0.0

    def check(self) -> dict:
        with self._lock:
            if self._cached is not None and self._clock() < self._expires:
                return self._cached
        result = self._fetch()
        ttl = ERROR_RETRY_S if result["status"] == STATUS_ERROR else CACHE_TTL_S
        with self._lock:
            self._cached, self._expires = result, self._clock() + ttl
        return result

    def _fetch(self) -> dict:
        base = {"current": self.current, "desktop": self.asset is not None}
        try:
            resp = self._http_get(
                LATEST_RELEASE_API,
                headers={"Accept": "application/vnd.github+json", "User-Agent": USER_AGENT},
                timeout=HTTP_TIMEOUT_S,
            )
            if resp.status_code != 200:
                raise ValueError(f"HTTP {resp.status_code}")
            data = resp.json()
            tag = data.get("tag_name")
            if not isinstance(tag, str) or parse_version(tag) is None:
                raise ValueError(f"unexpected tag {tag!r}")
        except Exception as exc:   # offline, rate-limited, malformed: the banner just stays hidden
            logger.info("Update check failed: %s", exc)
            return {**base, "status": STATUS_ERROR}

        latest = display_version(tag)
        release_url = data.get("html_url")
        if not (isinstance(release_url, str) and release_url.startswith(RELEASES_PAGE_PREFIX)):
            release_url = RELEASES_PAGE
        result = {**base, "latest": latest, "release_url": release_url}
        if not is_newer(tag, self.current):
            return {**result, "status": STATUS_CURRENT}
        if self.asset is not None:
            # A release is published before its build finishes (~25 min): wait for this
            # platform's download, so the banner never leads to a page without it.
            names = {a.get("name") for a in data.get("assets") or [] if isinstance(a, dict)}
            if self.asset not in names:
                return {**result, "status": STATUS_CURRENT}
            return {**result, "status": STATUS_AVAILABLE, "download_url": INSTALL_PAGE}
        return {**result, "status": STATUS_AVAILABLE, "download_url": SOURCE_UPDATE_HELP}
