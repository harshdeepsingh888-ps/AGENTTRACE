from __future__ import annotations

import json

import pytest

from helpers import make_trace
from obsyra.testing import CassetteMismatch, acassette_test, cassette_test, record_mode

pytest_plugins = ["pytester"]


def build(obs, state):
    @obs.span(kind="tool")
    def lookup(city: str) -> dict:
        state["calls"] += 1
        return {"city": city, "temp": 20}

    @obs.trace("agent")
    def agent() -> str:
        return f"{lookup(state['city'])['temp']} degrees"

    return agent


def test_record_modes(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    obs, _ = make_trace()
    state = {"calls": 0, "city": "Paris"}
    agent = build(obs, state)
    path = tmp_path / "weather.json"
    reports = tmp_path / "reports"
    monkeypatch.setenv("OBSYRA_REPORT_DIR", str(reports))

    monkeypatch.setenv("OBSYRA_RECORD", "none")
    with pytest.raises(AssertionError, match="OBSYRA_RECORD=missing"):
        cassette_test(agent, path, obsyra=obs)

    monkeypatch.setenv("OBSYRA_RECORD", "missing")
    first = cassette_test(agent, path, obsyra=obs)
    assert first.mode == "recorded" and first.value == "20 degrees" and state["calls"] == 1
    assert json.loads(path.read_text("utf-8"))["format"] == "obsyra.cassette"
    second = cassette_test(agent, path, obsyra=obs)
    assert second.mode == "replayed" and second.value == "20 degrees" and state["calls"] == 1
    assert second.replay.calls == {"cached": 1, "live": 1, "blocked": 0}

    monkeypatch.setenv("OBSYRA_RECORD", "all")
    assert cassette_test(agent, path, obsyra=obs).mode == "recorded" and state["calls"] == 2

    report = json.loads((reports / "weather.json").read_text("utf-8"))
    assert report["mode"] == "recorded" and report["record"]["outcome"] == {"ok": True, "value": "20 degrees"}

    monkeypatch.setenv("OBSYRA_RECORD", "none")
    state["city"] = "Berlin"
    with pytest.raises(CassetteMismatch, match=r"input_mismatch \(before\)") as raised:
        cassette_test(agent, path, obsyra=obs, name="changed input")
    assert raised.value.result.divergences[0].name == "lookup"
    report = json.loads((reports / "changed_input.json").read_text("utf-8"))
    assert report["replay"]["divergences"][0]["region"] == "before"


def test_record_mode_validation() -> None:
    assert record_mode({}) == "none"
    assert record_mode({"OBSYRA_RECORD": "Missing"}) == "missing"
    with pytest.raises(ValueError):
        record_mode({"OBSYRA_RECORD": "sometimes"})


async def test_async_cassette_test(tmp_path) -> None:
    obs, _ = make_trace()

    @obs.span(kind="llm")
    async def complete(prompt: str) -> str:
        return prompt[::-1]

    @obs.trace("async agent")
    async def agent() -> str:
        return await complete("abc")

    path = tmp_path / "async.json"
    assert (await acassette_test(agent, path, obsyra=obs, record="missing")).mode == "recorded"
    run = await acassette_test(agent, path, obsyra=obs, record="none")
    assert run.mode == "replayed" and run.value == "cba"


def test_the_pytest_fixture(pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("OBSYRA_RECORD", raising=False)
    pytester.makeini("[pytest]\nasyncio_default_fixture_loop_scope = function\n")
    pytester.makepyfile(
        """
        from obsyra import Obsyra

        obs = Obsyra(enabled=False, logger=lambda p: None)

        @obs.span(kind="tool")
        def roll() -> int:
            return 4

        @obs.trace("dice")
        def game() -> int:
            return roll() * 2

        def test_game(obsyra_cassette):
            run = obsyra_cassette(game)
            assert run.value == 8
            print("MODE", run.mode, run.cassette_path.name)
        """
    )
    first = pytester.runpytest_inprocess("-s", "-p", "no:cacheprovider")
    first.assert_outcomes(failed=1)
    monkeypatch.setenv("OBSYRA_RECORD", "missing")
    second = pytester.runpytest_inprocess("-s", "-p", "no:cacheprovider")
    second.assert_outcomes(passed=1)
    assert "MODE recorded test_game.json" in second.stdout.str()
    monkeypatch.setenv("OBSYRA_RECORD", "none")
    third = pytester.runpytest_inprocess("-s", "-p", "no:cacheprovider")
    third.assert_outcomes(passed=1)
    assert "MODE replayed test_game.json" in third.stdout.str()
