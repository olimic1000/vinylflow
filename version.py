"""The app's version. Bump it in the release PR, before tagging: the release workflows refuse
to build a tag that does not match (see .github/workflows/*-release.yml), and the update banner
compares this against GitHub's latest release."""

__version__ = "0.2.0-beta17"
