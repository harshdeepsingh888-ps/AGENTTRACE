from __future__ import annotations

import json

import pytest

from agenttrace.testing import CassetteMismatch, acassette_test, cassette_test, record_mode
from helpers import make_trace

pytest_plugins = ["pytester"]


def build(at, state):
    @at.span(kind="tool")
    def lookup(city: str) -> dict:
        state["calls"] += 1
        return {"city": city, "temp": 20}

    @at.trace("agent")
    def agent() -> str:
        return f"{lookup(state['city'])['temp']} degrees"

    return agent


def test_record_modes(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    at, _ = make_trace()
    state = {"calls": 0, "city": "Paris"}
    agent = build(at, state)
    path = tmp_path / "weather.json"
    reports = tmp_path / "reports"
    monkeypatch.setenv("AGENTTRACE_REPORT_DIR", str(reports))

    monkeypatch.setenv("AGENTTRACE_RECORD", "none")
    with pytest.raises(AssertionError, match="AGENTTRACE_RECORD=missing"):
        cassette_test(agent, path, at=at)

    monkeypatch.setenv("AGENTTRACE_RECORD", "missing")
    first = cassette_test(agent, path, at=at)
    assert first.mode == "recorded" and first.value == "20 degrees" and state["calls"] == 1
    assert json.loads(path.read_text("utf-8"))["format"] == "agenttrace.cassette"
    second = cassette_test(agent, path, at=at)
    assert second.mode == "replayed" and second.value == "20 degrees" and state["calls"] == 1
    assert second.replay.calls == {"cached": 1, "live": 1, "blocked": 0}

    monkeypatch.setenv("AGENTTRACE_RECORD", "all")
    assert cassette_test(agent, path, at=at).mode == "recorded" and state["calls"] == 2

    report = json.loads((reports / "weather.json").read_text("utf-8"))
    assert report["mode"] == "recorded" and report["record"]["outcome"] == {"ok": True, "value": "20 degrees"}

    monkeypatch.setenv("AGENTTRACE_RECORD", "none")
    state["city"] = "Berlin"
    with pytest.raises(CassetteMismatch, match=r"input_mismatch \(before\)") as raised:
        cassette_test(agent, path, at=at, name="changed input")
    assert raised.value.result.divergences[0].name == "lookup"
    report = json.loads((reports / "changed_input.json").read_text("utf-8"))
    assert report["replay"]["divergences"][0]["region"] == "before"


def test_record_mode_validation() -> None:
    assert record_mode({}) == "none"
    assert record_mode({"AGENTTRACE_RECORD": "Missing"}) == "missing"
    with pytest.raises(ValueError):
        record_mode({"AGENTTRACE_RECORD": "sometimes"})


async def test_async_cassette_test(tmp_path) -> None:
    at, _ = make_trace()

    @at.span(kind="llm")
    async def complete(prompt: str) -> str:
        return prompt[::-1]

    @at.trace("async agent")
    async def agent() -> str:
        return await complete("abc")

    path = tmp_path / "async.json"
    assert (await acassette_test(agent, path, at=at, record="missing")).mode == "recorded"
    run = await acassette_test(agent, path, at=at, record="none")
    assert run.mode == "replayed" and run.value == "cba"


def test_the_pytest_fixture(pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("AGENTTRACE_RECORD", raising=False)
    pytester.makeini("[pytest]\nasyncio_default_fixture_loop_scope = function\n")
    pytester.makepyfile(
        """
        from agenttrace import AgentTrace

        at = AgentTrace(enabled=False, logger=lambda p: None)

        @at.span(kind="tool")
        def roll() -> int:
            return 4

        @at.trace("dice")
        def game() -> int:
            return roll() * 2

        def test_game(agenttrace_cassette):
            run = agenttrace_cassette(game)
            assert run.value == 8
            print("MODE", run.mode, run.cassette_path.name)
        """
    )
    first = pytester.runpytest_inprocess("-s", "-p", "no:cacheprovider")
    first.assert_outcomes(failed=1)
    monkeypatch.setenv("AGENTTRACE_RECORD", "missing")
    second = pytester.runpytest_inprocess("-s", "-p", "no:cacheprovider")
    second.assert_outcomes(passed=1)
    assert "MODE recorded test_game.json" in second.stdout.str()
    monkeypatch.setenv("AGENTTRACE_RECORD", "none")
    third = pytester.runpytest_inprocess("-s", "-p", "no:cacheprovider")
    third.assert_outcomes(passed=1)
    assert "MODE replayed test_game.json" in third.stdout.str()
