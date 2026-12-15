from __future__ import annotations

import json

import pytest

from helpers import make_trace
from obsyra import (
    Obsyra,
    RecordedCallError,
    ReplayBlockedError,
    ReplayDivergenceError,
    ReplaySetupError,
)


class World:
    """A small agent: a search tool, a send tool with side effects, an llm-like step."""

    def __init__(self, obs: Obsyra) -> None:
        self.obs = obs
        self.calls: list[str] = []
        self.city = "Paris"

        @obs.span(kind="tool")
        def search(city: str) -> dict:
            self.calls.append(f"search {city}")
            return {"city": city, "temp": 21.5, "tags": ("sunny", "warm")}

        @obs.span(kind="llm")
        def think(facts: dict) -> str:
            self.calls.append("think")
            return f"It is {facts['temp']} in {facts['city']}"

        @obs.span(kind="tool")
        def send(text: str) -> str:
            self.calls.append(f"send {text}")
            return "sent"

        @obs.trace("agent")
        def agent() -> str:
            facts = search(self.city)
            answer = think(facts)
            send(answer)
            return answer

        self.agent = agent


def recorded(obs: Obsyra | None = None):
    obs = obs or make_trace()[0]
    world = World(obs)
    result = obs.record(world.agent)
    assert result.outcome.ok and result.cassette is not None
    return world, result


def span_id(cassette: dict, name: str) -> str:
    return next(span["spanId"] for span in cassette["spans"] if span["name"] == name)


def test_record_builds_a_cassette_without_a_server(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("OBSYRA_API_KEY", raising=False)
    obs = Obsyra(logger=lambda p: None)
    _world, result = recorded(obs)
    cassette = result.cassette
    assert cassette["format"] == "obsyra.cassette" and cassette["version"] == 1
    assert [span["name"] for span in cassette["spans"]] == ["agent", "search", "think", "send"]
    assert cassette["trace"]["traceId"] == result.trace_id and cassette["trace"]["spanCount"] == 4
    assert cassette["spans"][1]["output"] == {"city": "Paris", "temp": 21.5, "tags": ["sunny", "warm"]}
    assert result.outcome.value == "It is 21.5 in Paris"


def test_full_replay_serves_every_call_and_reruns_agent_code() -> None:
    world, rec = recorded()
    world.calls.clear()
    cassette = json.loads(json.dumps(rec.cassette))  # as read back from a file
    result = world.obs.replay(world.agent, cassette=cassette)
    assert result.outcome.ok and result.outcome.value == "It is 21.5 in Paris"
    assert world.calls == []
    assert result.divergences == [] and result.inputs_verified
    assert result.calls == {"cached": 3, "live": 1, "blocked": 0}
    assert result.from_span_id is None and result.reached_replay_point is False
    assert [step.mode for step in result.steps] == ["live", "cached", "cached", "cached"]


def test_replay_from_a_span_runs_it_and_gates_tools_after_it() -> None:
    world, rec = recorded()
    world.calls.clear()
    point = span_id(rec.cassette, "think")
    result = world.obs.replay(world.agent, cassette=rec.cassette, from_span_id=point)
    # think ran live with the same input, so send got the same input: served, not repeated.
    assert world.calls == ["think"]
    assert result.outcome.ok and result.reached_replay_point
    assert result.divergences == []


def test_a_changed_tool_input_after_the_point_is_blocked_unless_allowed() -> None:
    obs, _ = make_trace()
    sent = []

    @obs.span(kind="tool")
    def send(text: str) -> str:
        sent.append(text)
        return "sent"

    answers = iter(["first answer", "second answer"])

    @obs.span(kind="llm")
    def think() -> str:
        return next(answers)

    @obs.trace("agent")
    def agent() -> str:
        return send(think())

    rec = obs.record(agent)
    point = span_id(rec.cassette, "think")
    blocked = obs.replay(agent, cassette=rec.cassette, from_span_id=point)
    assert not blocked.outcome.ok and isinstance(blocked.outcome.error, ReplayBlockedError)
    assert blocked.calls["blocked"] == 1 and sent == ["first answer"]
    answers = iter(["third answer"])
    allowed = obs.replay(agent, cassette=rec.cassette, from_span_id=point, live_tools=["send"])
    assert allowed.outcome.ok and sent == ["first answer", "third answer"]
    assert [d.kind for d in allowed.divergences] == ["input_mismatch"]
    assert allowed.divergences[0].region == "after"


def test_an_input_mismatch_before_the_point_raises_with_its_region() -> None:
    world, rec = recorded()
    world.city = "Berlin"
    result = world.obs.replay(world.agent, cassette=rec.cassette, from_span_id=span_id(rec.cassette, "send"))
    error = result.outcome.error
    assert isinstance(error, ReplayDivergenceError)
    assert error.divergence.kind == "input_mismatch" and error.divergence.region == "before"
    assert error.divergence.name == "search"
    kinds = {(d.kind, d.region) for d in result.divergences}
    assert ("input_mismatch", "before") in kinds and ("replay_point_not_reached", "point") in kinds

    live = world.obs.replay(world.agent, cassette=rec.cassette, on_divergence="live", live_tools="all")
    assert live.outcome.ok and "search Berlin" in world.calls


def test_unexpected_missing_and_name_divergences() -> None:
    obs, _ = make_trace()

    @obs.span(kind="tool")
    def a() -> int:
        return 1

    @obs.span(kind="tool")
    def b() -> int:
        return 2

    @obs.trace("agent")
    def agent() -> int:
        return a() + b()

    rec = obs.record(agent)

    @obs.trace("agent")
    def fewer() -> int:
        return a()

    result = obs.replay(fewer, cassette=rec.cassette)
    assert result.outcome.ok
    assert [(d.kind, d.name, d.region) for d in result.divergences] == [("missing_call", "b", "before")]

    @obs.trace("agent")
    def more() -> int:
        return a() + b() + obs.span(kind="tool", name="c")(lambda: 3)()

    extra = obs.replay(more, cassette=rec.cassette)
    assert isinstance(extra.outcome.error, ReplayDivergenceError)
    assert extra.outcome.error.divergence.kind == "unexpected_call"

    @obs.trace("renamed")
    def renamed() -> int:
        return 0

    named = obs.replay(renamed, cassette=rec.cassette)
    assert named.divergences[0].kind == "name_mismatch"


def test_recorded_errors_are_raised_again() -> None:
    obs, _ = make_trace()

    @obs.span(kind="tool")
    def flaky() -> None:
        raise TimeoutError("upstream timed out")

    @obs.trace("agent")
    def agent() -> str:
        try:
            flaky()
        except TimeoutError:
            return "timeout"
        except RecordedCallError as error:
            return f"replayed {type(error).__name__}"
        return "no error"

    rec = obs.record(agent)
    assert rec.outcome.value == "timeout"
    result = obs.replay(agent, cassette=rec.cassette)
    assert result.outcome.value == "replayed TimeoutError"


async def test_async_replay_and_record() -> None:
    obs, _ = make_trace()
    calls = []

    @obs.span(kind="retrieval")
    async def fetch(query: str) -> list:
        calls.append(query)
        return [query.upper()]

    @obs.trace("async agent")
    async def agent() -> list:
        return await fetch("docs")

    rec = await obs.arecord(agent)
    assert rec.outcome.value == ["DOCS"]
    calls.clear()
    result = await obs.areplay(agent, cassette=rec.cassette)
    assert result.outcome.value == ["DOCS"] and calls == []
    assert result.calls["cached"] == 1


def test_with_block_tools_cannot_be_served_and_are_blocked() -> None:
    obs, _ = make_trace()

    @obs.trace("agent")
    def agent() -> str:
        with obs.span("lookup", kind="tool", input="q") as span:
            span.set_attributes({"x": 1})
        return "ok"

    rec = obs.record(agent)
    result = obs.replay(agent, cassette=rec.cassette)
    assert isinstance(result.outcome.error, ReplayBlockedError)
    assert obs.replay(agent, cassette=rec.cassette, live_tools=["lookup"]).outcome.ok


def test_spans_with_set_output_are_not_replayable() -> None:
    obs, _ = make_trace()

    @obs.trace("agent")
    def agent() -> None:
        obs.span(kind="tool", name="t")(lambda: obs.current_span().set_output("chosen"))()

    rec = obs.record(agent)
    with pytest.raises(ReplaySetupError) as raised:
        obs.replay(agent, cassette=rec.cassette)
    assert raised.value.code == "not_replayable" and len(raised.value.span_ids) == 1


def test_setup_errors() -> None:
    obs, _ = make_trace()
    world, rec = recorded(obs)
    cases = [
        (dict(), "invalid_options"),
        (dict(cassette=rec.cassette, source_trace_id="a" * 32), "invalid_options"),
        (dict(source_trace_id="nope"), "invalid_options"),
        (dict(cassette=rec.cassette, on_divergence="maybe"), "invalid_options"),
        (dict(cassette=rec.cassette, from_span_id="f" * 16), "span_not_found"),
        (dict(cassette={"format": "x"}), "invalid_cassette"),
    ]
    for options, code in cases:
        with pytest.raises(ReplaySetupError) as raised:
            obs.replay(world.agent, **options)
        assert raised.value.code == code, options

    def nested() -> None:
        obs.replay(world.agent, cassette=rec.cassette)

    outer = obs.replay(lambda: nested(), cassette=rec.cassette)
    assert isinstance(outer.outcome.error, ReplaySetupError) and outer.outcome.error.code == "nested_replay"


def test_cassettes_are_downloaded_from_the_server() -> None:
    _world, rec = recorded()
    seen = []

    def fetch(url: str, headers: dict) -> tuple[int, str]:
        seen.append((url, headers["Authorization"]))
        if rec.trace_id in url:
            return 200, json.dumps(rec.cassette)
        return 404, '{"error":{"message":"no such trace"}}'

    obs, transport = make_trace(_deps={"cassette_fetch": fetch})
    world2 = World(obs)
    result = obs.replay(world2.agent, source_trace_id=rec.trace_id)
    assert result.outcome.ok and world2.calls == []
    assert seen[0] == (f"http://obsyra.test/v1/traces/{rec.trace_id}/cassette", "Bearer at_test")
    with pytest.raises(ReplaySetupError) as raised:
        obs.replay(world2.agent, source_trace_id="b" * 32)
    assert raised.value.code == "cassette_not_found" and "no such trace" in str(raised.value)
    obs.flush(5)
    root = next(span for span in transport.spans if "parentSpanId" not in span)
    assert root["attributes"]["obsyra.replay.source_trace_id"] == rec.trace_id
    assert root["attributes"]["obsyra.replay.mode"] == "live"
    served = next(span for span in transport.spans if span["name"] == "search")
    assert served["attributes"]["obsyra.replay.mode"] == "cached"
    assert served["output"]["city"] == "Paris"


def test_no_server_without_an_api_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("OBSYRA_API_KEY", raising=False)
    obs = Obsyra(logger=lambda p: None)
    with pytest.raises(ReplaySetupError) as raised:
        obs.replay(lambda: None, source_trace_id="c" * 32)
    assert raised.value.code == "no_server"


def test_result_to_json() -> None:
    world, rec = recorded()
    result = world.obs.replay(world.agent, cassette=rec.cassette)
    data = result.to_json()
    assert data["outcome"] == {"ok": True, "value": "It is 21.5 in Paris"}
    assert data["calls"]["cached"] == 3 and data["steps"][1]["mode"] == "cached"
    assert "sourceSpanId" in data["steps"][1]
    json.dumps(data)


def test_a_root_name_mismatch_in_a_partial_replay_is_before_the_point() -> None:
    world, rec = recorded()

    @world.obs.trace("renamed agent")
    def renamed() -> str:
        return "x"

    result = world.obs.replay(renamed, cassette=rec.cassette, from_span_id=span_id(rec.cassette, "send"),
                             on_divergence="live")
    first = result.divergences[0]
    assert (first.kind, first.region) == ("name_mismatch", "before")


def test_binary_inputs_match_by_sha256_and_by_length_in_a_recording_from_before_the_hash() -> None:
    import re

    def build(obs: Obsyra, image: bytes, spy: list[int]):
        @obs.span(kind="tool")
        def describe(image: bytes) -> str:
            spy.append(1)
            return "a cat"

        @obs.trace("agent")
        def agent(image: bytes) -> str:
            return describe(image)

        return lambda: agent(image)

    recorder, _ = make_trace()
    record = recorder.record(build(recorder, b"cat!", []))
    cassette = record.cassette
    # The same recording as the SDK wrote it before binary hashes: "[Binary N bytes]".
    old_marker = re.compile(r"\[Binary (\d+) bytes sha256:[0-9a-f]{64}\]")
    legacy = json.loads(old_marker.sub(r"[Binary \1 bytes]", json.dumps(cassette)))
    assert legacy != cassette

    def replay(recording: dict, image: bytes):
        obs, _ = make_trace()
        spy: list[int] = []
        result = obs.replay(build(obs, image, spy), cassette=recording, on_divergence="live")
        return result, len(spy)

    same, live = replay(cassette, b"cat!")
    assert same.divergences == [] and live == 0 and same.inputs_verified

    other, _ = replay(cassette, b"dog!")  # same length, other bytes: no longer taken for the recorded call
    assert [d.kind for d in other.divergences] == ["input_mismatch", "input_mismatch"]

    old, live = replay(legacy, b"dog!")  # an old recording still replays without input_mismatch, by length
    assert old.divergences == [] and live == 0 and old.inputs_verified
    other_length, _ = replay(legacy, b"horse")
    assert any(d.kind == "input_mismatch" for d in other_length.divergences)
