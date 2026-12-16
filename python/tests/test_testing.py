from __future__ import annotations

import json

import pytest

from helpers import make_trace
from reincarn8.testing import CassetteMismatch, acassette_test, cassette_test, record_mode

pytest_plugins = ["pytester"]


def build(r8, state):
    @r8.span(kind="tool")
    def lookup(city: str) -> dict:
        state["calls"] += 1
        return {"city": city, "temp": 20}

    @r8.trace("agent")
    def agent() -> str:
        return f"{lookup(state['city'])['temp']} degrees"

    return agent


def test_record_modes(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    r8, _ = make_trace()
    state = {"calls": 0, "city": "Paris"}
    agent = build(r8, state)
    path = tmp_path / "weather.json"
    reports = tmp_path / "reports"
    monkeypatch.setenv("REINCARN8_REPORT_DIR", str(reports))

    monkeypatch.setenv("REINCARN8_RECORD", "none")
    with pytest.raises(AssertionError, match="REINCARN8_RECORD=missing"):
        cassette_test(agent, path, reincarn8=r8)

    monkeypatch.setenv("REINCARN8_RECORD", "missing")
    first = cassette_test(agent, path, reincarn8=r8)
    assert first.mode == "recorded" and first.value == "20 degrees" and state["calls"] == 1
    assert json.loads(path.read_text("utf-8"))["format"] == "reincarn8.cassette"
    second = cassette_test(agent, path, reincarn8=r8)
    assert second.mode == "replayed" and second.value == "20 degrees" and state["calls"] == 1
    assert second.replay.calls == {"cached": 1, "live": 1, "blocked": 0}

    monkeypatch.setenv("REINCARN8_RECORD", "all")
    assert cassette_test(agent, path, reincarn8=r8).mode == "recorded" and state["calls"] == 2

    report = json.loads((reports / "weather.json").read_text("utf-8"))
    assert report["mode"] == "recorded" and report["record"]["outcome"] == {"ok": True, "value": "20 degrees"}

    monkeypatch.setenv("REINCARN8_RECORD", "none")
    state["city"] = "Berlin"
    with pytest.raises(CassetteMismatch, match=r"input_mismatch \(before\)") as raised:
        cassette_test(agent, path, reincarn8=r8, name="changed input")
    assert raised.value.result.divergences[0].name == "lookup"
    report = json.loads((reports / "changed_input.json").read_text("utf-8"))
    assert report["replay"]["divergences"][0]["region"] == "before"


def test_record_mode_validation() -> None:
    assert record_mode({}) == "none"
    assert record_mode({"REINCARN8_RECORD": "Missing"}) == "missing"
    with pytest.raises(ValueError):
        record_mode({"REINCARN8_RECORD": "sometimes"})


async def test_async_cassette_test(tmp_path) -> None:
    r8, _ = make_trace()

    @r8.span(kind="llm")
    async def complete(prompt: str) -> str:
        return prompt[::-1]

    @r8.trace("async agent")
    async def agent() -> str:
        return await complete("abc")

    path = tmp_path / "async.json"
    assert (await acassette_test(agent, path, reincarn8=r8, record="missing")).mode == "recorded"
    run = await acassette_test(agent, path, reincarn8=r8, record="none")
    assert run.mode == "replayed" and run.value == "cba"


def test_the_pytest_fixture(pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("REINCARN8_RECORD", raising=False)
    pytester.makeini("[pytest]\nasyncio_default_fixture_loop_scope = function\n")
    pytester.makepyfile(
        """
        from reincarn8 import Reincarn8

        r8 = Reincarn8(enabled=False, logger=lambda p: None)

        @r8.span(kind="tool")
        def roll() -> int:
            return 4

        @r8.trace("dice")
        def game() -> int:
            return roll() * 2

        def test_game(reincarn8_cassette):
            run = reincarn8_cassette(game)
            assert run.value == 8
            print("MODE", run.mode, run.cassette_path.name)
        """
    )
    first = pytester.runpytest_inprocess("-s", "-p", "no:cacheprovider")
    first.assert_outcomes(failed=1)
    monkeypatch.setenv("REINCARN8_RECORD", "missing")
    second = pytester.runpytest_inprocess("-s", "-p", "no:cacheprovider")
    second.assert_outcomes(passed=1)
    assert "MODE recorded test_game.json" in second.stdout.str()
    monkeypatch.setenv("REINCARN8_RECORD", "none")
    third = pytester.runpytest_inprocess("-s", "-p", "no:cacheprovider")
    third.assert_outcomes(passed=1)
    assert "MODE replayed test_game.json" in third.stdout.str()
