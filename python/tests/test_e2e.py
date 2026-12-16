"""End to end: Python records -> the TypeScript server -> cassette -> Python replays offline.

Skipped unless TEST_DATABASE_URL is set (use a database of its own, such as
obsyra_test_py: the test migrates it and adds a project). The server is
started from this repository with Node (npm ci first), on OBSYRA_E2E_PORT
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

    from obsyra import Obsyra

    base_url, api_key = server
    obs = Obsyra(api_key=api_key, base_url=base_url, flush_interval=0.1)
    model = FakeOpenAI()
    with_spans = obs.record(lambda: run_agent(obs, model.client()))
    answer = with_spans.outcome.unwrap()["answer"]
    assert model.requests == 2
    assert obs.flush(20) and obs.stats().dropped_spans == 0 and obs.stats().exported_spans == 5

    # Full replay from the server's cassette: nothing reaches the model.
    offline = FakeOpenAI()
    full = obs.replay(lambda: run_agent(obs, offline.client()), source_trace_id=with_spans.trace_id)
    assert full.outcome.ok, full.outcome.error
    assert full.divergences == [] and full.inputs_verified
    assert full.outcome.value["answer"] == answer
    assert offline.requests == 0
    assert full.calls == {"cached": 4, "live": 1, "blocked": 0}

    # From the second model call: it runs live; what came before is served.
    second_call = [s for s in with_spans.cassette["spans"] if s["kind"] == "llm"][1]["spanId"]
    partial_model = FakeOpenAI()
    partial = obs.replay(
        lambda: run_agent(obs, partial_model.client(), weather_api=create_fixed_weather_api()),
        source_trace_id=with_spans.trace_id, from_span_id=second_call,
    )
    assert partial.outcome.ok and partial.reached_replay_point and partial.divergences == []
    assert partial_model.requests == 1
    assert obs.flush(20)

    # The replays were recorded too, linked to their source.
    request = urllib.request.Request(
        f"{base_url}/v1/traces/{full.trace_id}/cassette", headers={"Authorization": f"Bearer {api_key}"}
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        replay_cassette = json.loads(response.read())
    root = next(s for s in replay_cassette["spans"] if s["parentSpanId"] is None)
    assert root["attributes"]["obsyra.replay.source_trace_id"] == with_spans.trace_id
    obs.shutdown(10)
