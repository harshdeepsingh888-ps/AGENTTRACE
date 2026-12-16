"""End to end: examples/python-openai-agents' main.py, then replay.py, against a real server.

Skipped unless TEST_DATABASE_URL is set (see conftest.py). The scripts run as a user runs them, in
their own processes from the example's folder; the server's diff then shows what the replay did.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import urllib.request
from typing import Any

import pytest

from e2e_server import DATABASE_URL, REPO

pytestmark = pytest.mark.skipif(not DATABASE_URL, reason="TEST_DATABASE_URL is not set")
pytest.importorskip("agents")  # openai-agents: in the dev extra

EXAMPLE = REPO / "examples" / "python-openai-agents"


def run_script(server: tuple[str, str], *args: str) -> str:
    base_url, api_key = server
    env = {**os.environ, "REINCARN8_API_KEY": api_key, "REINCARN8_BASE_URL": base_url, "PYTHONUTF8": "1"}
    done = subprocess.run(
        [sys.executable, *args], cwd=EXAMPLE, env=env, capture_output=True, timeout=120, check=False,
        # The scripts write UTF-8 (PYTHONUTF8); read it as such, not in the locale's encoding (cp1252 on Windows).
        text=True, encoding="utf-8",
    )
    assert done.returncode == 0, f"{args} failed:\n{done.stdout}\n{done.stderr}"
    return done.stdout


def get_json(server: tuple[str, str], path: str) -> Any:
    base_url, api_key = server
    request = urllib.request.Request(f"{base_url}{path}", headers={"Authorization": f"Bearer {api_key}"})
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.loads(response.read())


def test_the_agents_sdk_run_is_recorded_and_replays_from_the_failed_tool_call(server) -> None:
    recorded = run_script(server, "main.py")
    assert "Answer: It's 14°C with light rain in Oslo, so yes, take an umbrella." in recorded
    found = re.search(r"^Trace ID: ([0-9a-f]{32}) \(6 spans sent, 0 dropped\)$", recorded, re.M)
    assert found, recorded
    trace_id = found.group(1)

    replayed = run_script(server, "replay.py", trace_id)
    found = re.search(r"^Replay trace ID: ([0-9a-f]{32}) \(\d+ spans sent, 0 dropped\)$", replayed, re.M)
    assert found, replayed
    replay_id = found.group(1)
    base_url, _ = server
    viewer_url = base_url.replace("127.0.0.1", "localhost")
    assert f"{viewer_url}/diff?base={trace_id}&head={replay_id}" in replayed
    assert "No divergences: up to the replay point, every call matched the recording." in replayed

    # The replay hint names the interpreter that ran main.py, and the replay shows real serving times.
    assert re.search(r"^  .+ replay\.py [0-9a-f]{32}$", recorded, re.M), recorded
    assert re.search(r"llm chat gpt-4\.1-mini +served from recording \(\d+ ms, \$0\)", replayed), replayed

    diff = get_json(server, f"/v1/diff?base={trace_id}&head={replay_id}")
    assert diff["relation"] == "replay"
    rows = [
        (row["state"], (row["base"] or row["head"])["kind"], (row["base"] or row["head"])["name"])
        for row in diff["rows"]
    ]
    assert rows == [
        ("same", "agent", "weather-agent"),
        # The model call before the failure was served from the recording.
        ("cached", "llm", "chat gpt-4.1-mini"),
        # The failed call ran live with the API fixed, and succeeded.
        ("changed", "tool", "get_weather"),
        # So the model answered at once, where the recording had it ask for the weather again...
        ("changed", "llm", "chat gpt-4.1-mini"),
        # ...and the retry and the answer after it are gone.
        ("removed", "tool", "get_weather"),
        ("removed", "llm", "chat gpt-4.1-mini"),
    ]
    first = next(row for row in diff["rows"] if row["key"] == diff["summary"]["firstDivergence"])
    assert (first["base"]["name"], first["base"]["status"], first["head"]["status"]) == ("get_weather", "error", "ok")
    assert diff["summary"]["counts"]["cached"] == 1
