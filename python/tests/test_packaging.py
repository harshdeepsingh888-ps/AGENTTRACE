"""The version the SDK reports (User-Agent) is the one pyproject.toml publishes."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

from agenttrace import SDK_VERSION

PYPROJECT = Path(__file__).resolve().parents[1] / "pyproject.toml"


@pytest.mark.skipif(sys.version_info < (3, 11), reason="tomllib is new in Python 3.11")
def test_sdk_version_matches_pyproject() -> None:
    import tomllib

    project = tomllib.loads(PYPROJECT.read_text("utf-8"))["project"]
    assert project["version"] == SDK_VERSION
