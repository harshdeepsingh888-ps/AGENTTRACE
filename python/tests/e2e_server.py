"""Settings of the end-to-end tests' server (the fixture is in conftest.py)."""

from __future__ import annotations

import os
from pathlib import Path

#: A database of the end-to-end tests' own; they are skipped without it.
DATABASE_URL = os.environ.get("TEST_DATABASE_URL", "")
PORT = int(os.environ.get("AGENTTRACE_E2E_PORT", "4200"))
REPO = Path(__file__).resolve().parents[2]
