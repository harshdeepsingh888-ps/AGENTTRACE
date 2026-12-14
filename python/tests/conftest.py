"""The end-to-end tests' server: the TypeScript server from this repository, on its own database.

Started once per session, and only when TEST_DATABASE_URL is set (use a database of its own, such as
agenttrace_test_py: it is migrated and given a project). Node runs it (npm ci first), on
AGENTTRACE_E2E_PORT (default 4200).
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import time
import urllib.request

import pytest

from e2e_server import DATABASE_URL, PORT, REPO


def node(*args: str, env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [shutil.which("node") or "node", "--import", "tsx", *args],
        cwd=REPO, env=env, capture_output=True, text=True, timeout=120, check=False,
    )


@pytest.fixture(scope="session")
def server():
    """(base_url, api_key) of a running server."""
    if not DATABASE_URL:
        pytest.skip("TEST_DATABASE_URL is not set")
    env = {**os.environ, "DATABASE_URL": DATABASE_URL, "PORT": str(PORT)}
    migrated = node("packages/server/src/config/migrate.ts", env=env)
    assert migrated.returncode == 0, migrated.stderr
    created = node("packages/server/src/scripts/create-key.ts", "--project", "python-e2e", env=env)
    assert created.returncode == 0, created.stderr
    api_key = re.findall(r"^\s+(\S{20,})\s*$", created.stdout, re.M)[-1]
    process = subprocess.Popen(
        [shutil.which("node") or "node", "--import", "tsx", "packages/server/src/server.ts"],
        cwd=REPO, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    base_url = f"http://127.0.0.1:{PORT}"
    try:
        deadline = time.monotonic() + 60
        while True:
            try:
                with urllib.request.urlopen(f"{base_url}/health", timeout=2) as response:
                    if response.status == 200:
                        break
            except OSError:
                pass
            if process.poll() is not None or time.monotonic() > deadline:
                output = process.stdout.read() if process.stdout else ""
                pytest.fail(f"the server did not start: {output[-2000:]}")
            time.sleep(0.3)
        yield base_url, api_key
    finally:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
