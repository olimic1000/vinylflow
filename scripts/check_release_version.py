"""Fail unless version.py matches a release tag: `python scripts/check_release_version.py v0.2.0-beta17`.

Run by the release workflows before building, and before the local arm64 build, so a build
never ships with a stale version (it would offer itself as an update forever)."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from update_check import display_version, parse_version  # noqa: E402
from version import __version__  # noqa: E402


def main(argv) -> int:
    if len(argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    tag = argv[1]
    if parse_version(tag) is None:
        print(f"'{tag}' is not a version tag such as v0.2.0-beta17", file=sys.stderr)
        return 1
    if display_version(tag) != __version__:
        print(f"version.py says {__version__} but the tag is {tag}: bump version.py first", file=sys.stderr)
        return 1
    print(f"version.py matches {tag}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
