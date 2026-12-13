"""End to end: Python records -> the TypeScript server -> cassette -> Python replays offline.

Skipped unless TEST_DATABASE_URL is set (use a database of its own, such as
agenttrace_test_py: the test migrates it and adds a project). The server is
started from this repository with Node (npm ci first), on AGENTTRACE_E2E_PORT
(default 4200).
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import pytest

DATABASE_URL = os.environ.get("TEST_DATABASE_URL", "")
PORT = int(os.environ.get("AGENTTRACE_E2E_PORT", "4200"))
REPO = Path(__file__).resolve().parents[2]
pytestmark = pytest.mark.skipif(not DATABASE_URL, reason="TEST_DATABASE_URL is not set")

sys.path.insert(0, str(REPO / "python" / "examples"))


def node(*args: str, env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [shutil.which("node") or "node", "--import", "tsx", *args],
        cwd=REPO, env=env, capture_output=True, text=True, timeout=120, check=False,
    )


@pytest.fixture(scope="module")
def server():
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


def test_record_send_download_and_replay_offline(server) -> None:
    from weather_agent import FakeOpenAI, make_weather_api, run_agent

    from agenttrace import AgentTrace

    base_url, api_key = server
    at = AgentTrace(api_key=api_key, base_url=base_url, flush_interval=0.1)
    model = FakeOpenAI()
    with_spans = at.record(lambda: run_agent(at, model.client()))
    answer = with_spans.outcome.unwrap()["answer"]
    assert model.requests == 2
    assert at.flush(20) and at.stats().dropped_spans == 0 and at.stats().exported_spans == 5

    # Full replay from the server's cassette: nothing reaches the model.
    offline = FakeOpenAI()
    full = at.replay(lambda: run_agent(at, offline.client()), source_trace_id=with_spans.trace_id)
    assert full.outcome.ok, full.outcome.error
    assert full.divergences == [] and full.inputs_verified
    assert full.outcome.value["answer"] == answer
    assert offline.requests == 0
    assert full.calls == {"cached": 4, "live": 1, "blocked": 0}

    # From the second model call: it runs live; what came before is served.
    second_call = [s for s in with_spans.cassette["spans"] if s["kind"] == "llm"][1]["spanId"]
    partial_model = FakeOpenAI()
    partial = at.replay(
        lambda: run_agent(at, partial_model.client(), weather_api=make_weather_api(flaky=False)),
        source_trace_id=with_spans.trace_id, from_span_id=second_call,
    )
    assert partial.outcome.ok and partial.reached_replay_point and partial.divergences == []
    assert partial_model.requests == 1
    assert at.flush(20)

    # The replays were recorded too, linked to their source.
    request = urllib.request.Request(
        f"{base_url}/v1/traces/{full.trace_id}/cassette", headers={"Authorization": f"Bearer {api_key}"}
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        replay_cassette = json.loads(response.read())
    root = next(s for s in replay_cassette["spans"] if s["parentSpanId"] is None)
    assert root["attributes"]["agenttrace.replay.source_trace_id"] == with_spans.trace_id
    at.shutdown(10)
