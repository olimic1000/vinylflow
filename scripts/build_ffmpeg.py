"""Which ffmpeg binary a build bundles (used by VinylFlow.spec).

On Windows `choco install ffmpeg` puts a *shim* on PATH: a ~400 KB launcher in
`chocolatey\\bin` that starts the real program by a path relative to itself. Bundled into the
app it finds nothing on the user's machine and exits with -1 and no output, so every ffmpeg
call fails (issue #112). The real binary is in the package's own folder.
"""

import os
import shutil
import sys
from pathlib import Path
from typing import Optional

# A static Windows ffmpeg.exe is tens of MB; the Chocolatey shim is about 0.4 MB.
MIN_WINDOWS_FFMPEG_BYTES = 5 * 1024 * 1024
# Where the Chocolatey `ffmpeg` package keeps the real binary, below the Chocolatey root.
CHOCOLATEY_FFMPEG = ("lib", "ffmpeg", "tools", "ffmpeg", "bin", "ffmpeg.exe")


def resolve_build_ffmpeg(found: Optional[str], platform: str = sys.platform,
                         override: Optional[str] = None) -> str:
    """The ffmpeg to bundle: `override` (VINYLFLOW_BUILD_FFMPEG) if set, else `found` (the one
    on PATH), with a Chocolatey shim replaced by the binary it points to. Raises RuntimeError
    when there is none, or when a Windows binary is too small to be ffmpeg itself."""
    chosen = override or found
    if not chosen:
        raise RuntimeError("ffmpeg was not found on PATH. Install ffmpeg before building.")
    path = Path(chosen)
    if not platform.startswith("win"):
        return str(path)
    if not override and path.parent.name.lower() == "bin" and path.parent.parent.name.lower() == "chocolatey":
        real = path.parent.parent.joinpath(*CHOCOLATEY_FFMPEG)
        if not real.is_file():
            raise RuntimeError(f"{path} is a Chocolatey shim and the real ffmpeg is not at {real}. "
                               "Set VINYLFLOW_BUILD_FFMPEG to the real ffmpeg.exe.")
        path = real
    size = path.stat().st_size
    if size < MIN_WINDOWS_FFMPEG_BYTES:
        raise RuntimeError(f"{path} is only {size} bytes: a launcher or shim, not ffmpeg itself. "
                           "Set VINYLFLOW_BUILD_FFMPEG to the real ffmpeg.exe.")
    return str(path)


def build_ffmpeg() -> str:
    return resolve_build_ffmpeg(shutil.which("ffmpeg"), override=os.environ.get("VINYLFLOW_BUILD_FFMPEG"))
