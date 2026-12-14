"""The Agents SDK weather agent as a test: its recorded run, tests/cassettes/agents-weather.cassette.json, is
replayed offline and must still match. No server, no API key, no model: the cassette is all it needs.

After an intended change, record it again (it overwrites the cassette):

    AGENTTRACE_RECORD=all python -m pytest          # bash
    $env:AGENTTRACE_RECORD="all"; python -m pytest  # PowerShell
"""

from __future__ import annotations

from pathlib import Path

from agents_weather import FakeOpenAI, create_fixed_weather_api, run_agent

from agenttrace import AgentTrace
from agenttrace.testing import acassette_test

CASSETTE = Path(__file__).parent / "cassettes" / "agents-weather.cassette.json"


def quiet_agent_trace() -> AgentTrace:
    # enabled=False: record() and replay() work without a server; the logger skips the notice.
    return AgentTrace(enabled=False, logger=lambda _problem: None)


async def test_the_agents_sdk_weather_agent_still_does_what_its_cassette_recorded() -> None:
    at = quiet_agent_trace()
    model = FakeOpenAI()
    # The weather API with its timeout fixed: the model calls the tool once, then answers.
    run = await acassette_test(
        lambda: run_agent(at, model.client(), weather_api=create_fixed_weather_api()), CASSETTE, at=at
    )

    assert run.value["answer"] == "It's 14°C with light rain in Oslo, so yes, take an umbrella."
    if run.mode == "replayed":
        # Both model calls and the tool came from the cassette; only the agent span ran.
        assert run.replay.calls == {"cached": 3, "live": 1, "blocked": 0}
        assert model.requests == 0


async def test_a_replay_from_the_failed_tool_call_serves_the_model_call_before_it() -> None:
    """What replay.py does, without a server: record the run whose tool times out, then replay it from the failed
    call with the tool fixed."""
    at = quiet_agent_trace()
    recorded = await at.arecord(lambda: run_agent(at, FakeOpenAI().client()))
    assert recorded.outcome.ok, recorded.outcome.error
    spans = recorded.cassette["spans"]
    assert [(span["kind"], span["name"], span["status"]) for span in spans] == [
        ("agent", "weather-agent", "ok"),
        ("llm", "chat gpt-4.1-mini", "ok"),
        ("tool", "get_weather", "error"),
        ("llm", "chat gpt-4.1-mini", "ok"),
        ("tool", "get_weather", "ok"),
        ("llm", "chat gpt-4.1-mini", "ok"),
    ]
    failed = spans[2]

    model = FakeOpenAI()
    result = await at.areplay(
        lambda: run_agent(at, model.client(), weather_api=create_fixed_weather_api()),
        cassette=recorded.cassette,
        from_span_id=failed["spanId"],
    )
    assert result.outcome.value["answer"].endswith("so yes, take an umbrella.")
    # The first model call is served; the fixed tool and the answer run live, so the retry is gone.
    assert [d for d in result.divergences if d.region != "after"] == []
    assert result.calls == {"cached": 1, "live": 3, "blocked": 0}
    assert model.requests == 1
