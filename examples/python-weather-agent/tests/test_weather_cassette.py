"""The weather agent as a test: its recorded run, tests/cassettes/weather.cassette.json, is replayed
offline and must still match. No server, no API key, no model: the cassette is all it needs.

After an intended change, record it again (it overwrites the cassette):

    AGENTTRACE_RECORD=all python -m pytest          # bash
    $env:AGENTTRACE_RECORD="all"; python -m pytest  # PowerShell
"""

from __future__ import annotations

from pathlib import Path

from weather_agent import FakeOpenAI, create_fixed_weather_api, run_agent

from agenttrace import AgentTrace
from agenttrace.testing import cassette_test

CASSETTE = Path(__file__).parent / "cassettes" / "weather.cassette.json"


def quiet_agent_trace() -> AgentTrace:
    # enabled=False: record() and replay() work without a server; the logger skips the notice.
    return AgentTrace(enabled=False, logger=lambda _problem: None)


def test_the_weather_agent_still_does_what_its_cassette_recorded() -> None:
    at = quiet_agent_trace()
    model = FakeOpenAI()
    # The weather API with its timeout fixed, as examples/basic-agent records its cassette.
    run = cassette_test(
        lambda: run_agent(at, model.client(), weather_api=create_fixed_weather_api()), CASSETTE, at=at
    )

    assert "umbrella" in run.value["answer"]
    if run.mode == "replayed":
        # Both model calls and the tool came from the cassette; only the agent span ran.
        assert run.replay.calls == {"cached": 3, "live": 1, "blocked": 0}
        assert model.requests == 0


def test_the_fixture_names_the_cassette_after_the_test(agenttrace_cassette) -> None:
    # The pytest plugin's fixture: tests/cassettes/<test name>.json.
    at = quiet_agent_trace()
    run = agenttrace_cassette(
        lambda: run_agent(at, FakeOpenAI().client(), weather_api=create_fixed_weather_api()), at=at
    )
    assert run.value["answer"].startswith("It's 14°C with light rain in Oslo")
