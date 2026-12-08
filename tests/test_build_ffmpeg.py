"""The Windows build must bundle ffmpeg itself, not the Chocolatey shim found on PATH (#112)."""

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
from build_ffmpeg import CHOCOLATEY_FFMPEG, MIN_WINDOWS_FFMPEG_BYTES, resolve_build_ffmpeg  # noqa: E402


def write(path: Path, size: int) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "wb") as handle:
        handle.truncate(size)
    return path


def chocolatey(tmp_path, real_size=MIN_WINDOWS_FFMPEG_BYTES):
    root = tmp_path / "chocolatey"
    shim = write(root / "bin" / "ffmpeg.EXE", 392704)
    real = root.joinpath(*CHOCOLATEY_FFMPEG)
    if real_size is not None:
        write(real, real_size)
    return shim, real


def test_a_chocolatey_shim_is_replaced_by_the_binary_it_points_to(tmp_path):
    shim, real = chocolatey(tmp_path)
    assert resolve_build_ffmpeg(str(shim), platform="win32") == str(real)


def test_a_shim_without_its_real_binary_stops_the_build(tmp_path):
    shim, _ = chocolatey(tmp_path, real_size=None)
    with pytest.raises(RuntimeError, match="Chocolatey shim"):
        resolve_build_ffmpeg(str(shim), platform="win32")


def test_a_windows_binary_too_small_to_be_ffmpeg_stops_the_build(tmp_path):
    small = write(tmp_path / "tools" / "ffmpeg.exe", 392704)
    with pytest.raises(RuntimeError, match="not ffmpeg itself"):
        resolve_build_ffmpeg(str(small), platform="win32")
    with pytest.raises(RuntimeError, match="not ffmpeg itself"):
        resolve_build_ffmpeg(None, platform="win32", override=str(small))


def test_a_real_windows_binary_and_an_override_are_used_as_given(tmp_path):
    real = write(tmp_path / "ffmpeg" / "bin" / "ffmpeg.exe", MIN_WINDOWS_FFMPEG_BYTES)
    assert resolve_build_ffmpeg(str(real), platform="win32") == str(real)
    shim, _ = chocolatey(tmp_path)
    assert resolve_build_ffmpeg(str(shim), platform="win32", override=str(real)) == str(real)


def test_other_platforms_keep_the_binary_on_path_whatever_its_size(tmp_path):
    # Homebrew's ffmpeg is a small, dynamically linked binary; PyInstaller collects its libraries.
    brew = write(tmp_path / "bin" / "ffmpeg", 400000)
    assert resolve_build_ffmpeg(str(brew), platform="darwin") == str(brew)


def test_no_ffmpeg_at_all_stops_the_build():
    with pytest.raises(RuntimeError, match="not found on PATH"):
        resolve_build_ffmpeg(None, platform="darwin")
