"""End to end: Python records -> the TypeScript server -> cassette -> Python replays offline.

Skipped unless TEST_DATABASE_URL is set (use a database of its own, such as
reincarn8_test_py: the test migrates it and adds a project). The server is
started from this repository with Node (npm ci first), on REINCARN8_E2E_PORT
(default 4200).
"""

from __future__ import annotations

import json
import sys
import urllib.request

import pytest

from e2e_server import DATABASE_URL, REPO

pytestmark = pytest.mark.skipif(not DATABASE_URL, reason="TEST_DATABASE_URL is not set")

sys.path.insert(0, str(REPO / "examples" / "python-weather-agent"))


def test_record_send_download_and_replay_offline(server) -> None:
    from weather_agent import FakeOpenAI, create_fixed_weather_api, run_agent

    from reincarn8 import Reincarn8

    base_url, api_key = server
    r8 = Reincarn8(api_key=api_key, base_url=base_url, flush_interval=0.1)
    model = FakeOpenAI()
    with_spans = r8.record(lambda: run_agent(r8, model.client()))
    answer = with_spans.outcome.unwrap()["answer"]
    assert model.requests == 2
    assert r8.flush(20) and r8.stats().dropped_spans == 0 and r8.stats().exported_spans == 5

    # Full replay from the server's cassette: nothing reaches the model.
    offline = FakeOpenAI()
    full = r8.replay(lambda: run_agent(r8, offline.client()), source_trace_id=with_spans.trace_id)
    assert full.outcome.ok, full.outcome.error
    assert full.divergences == [] and full.inputs_verified
    assert full.outcome.value["answer"] == answer
    assert offline.requests == 0
    assert full.calls == {"cached": 4, "live": 1, "blocked": 0}

    # From the second model call: it runs live; what came before is served.
    second_call = [s for s in with_spans.cassette["spans"] if s["kind"] == "llm"][1]["spanId"]
    partial_model = FakeOpenAI()
    partial = r8.replay(
        lambda: run_agent(r8, partial_model.client(), weather_api=create_fixed_weather_api()),
        source_trace_id=with_spans.trace_id, from_span_id=second_call,
    )
    assert partial.outcome.ok and partial.reached_replay_point and partial.divergences == []
    assert partial_model.requests == 1
    assert r8.flush(20)

    # The replays were recorded too, linked to their source.
    request = urllib.request.Request(
        f"{base_url}/v1/traces/{full.trace_id}/cassette", headers={"Authorization": f"Bearer {api_key}"}
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        replay_cassette = json.loads(response.read())
    root = next(s for s in replay_cassette["spans"] if s["parentSpanId"] is None)
    assert root["attributes"]["reincarn8.replay.source_trace_id"] == with_spans.trace_id
    r8.shutdown(10)
