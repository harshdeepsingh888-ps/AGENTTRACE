"""The OpenAI Agents SDK (openai-agents) over a wrapped AsyncOpenAI client: recorded, replayed, cassette-tested.

No network: the real AsyncOpenAI client talks to an httpx MockTransport that answers with scripted Responses API
payloads. The Agents SDK's own tracing is turned off, so it exports nothing either. Skipped where openai-agents is
not installed (it is in the dev extra).
"""

from __future__ import annotations

from typing import Any

import pytest

agents = pytest.importorskip("agents")

from agents import (  # noqa: E402
    Agent,
    ModelSettings,
    OpenAIResponsesModel,
    Runner,
    function_tool,
    set_default_openai_client,
    set_tracing_disabled,
)
from agents.models import _openai_shared  # noqa: E402

from helpers import make_trace  # noqa: E402
from llm_helpers import MockLlm, response_object  # noqa: E402
from obsyra import wrap_openai  # noqa: E402
from obsyra.testing import acassette_test  # noqa: E402

QUESTION = "Umbrella in Oslo?"
ANSWER = "It's 14°C with light rain in Oslo: take an umbrella."


@pytest.fixture(autouse=True)
def agents_sdk_tracing_off():
    """The Agents SDK traces to OpenAI's platform by default: off here, so the tests send nothing."""
    set_tracing_disabled(True)
    yield
    set_tracing_disabled(False)


def tool_call_response() -> dict[str, Any]:
    return {
        **response_object(),
        "id": "resp_tool",
        "output": [{"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "get_weather",
                    "arguments": '{"city":"Oslo"}', "status": "completed"}],
        "usage": {"input_tokens": 50, "output_tokens": 10, "total_tokens": 60,
                  "input_tokens_details": {"cached_tokens": 20, "cache_write_tokens": 8},
                  "output_tokens_details": {"reasoning_tokens": 0}},
    }


def answer_response() -> dict[str, Any]:
    return {**response_object(ANSWER), "id": "resp_answer"}


def events(response: dict[str, Any]) -> list[dict[str, Any]]:
    """The Responses API stream for `response`: created, the text deltas of a message, completed."""
    stream = [{"type": "response.created", "sequence_number": 0,
               "response": {**response, "status": "in_progress", "output": [], "usage": None}}]
    for item in response["output"]:
        for part in item.get("content", []):
            stream.append({"type": "response.output_text.delta", "sequence_number": len(stream), "item_id": item["id"],
                           "output_index": 0, "content_index": 0, "delta": part["text"], "logprobs": []})
    stream.append({"type": "response.completed", "sequence_number": len(stream), "response": response})
    return stream


def scripted(streamed: bool, *responses: dict[str, Any]) -> MockLlm:
    mock = MockLlm("openai")
    for response in responses:
        if streamed:
            mock.sse(events(response))
        else:
            mock.json(response)
    return mock


class WeatherAgent:
    """An Agents SDK agent with one function tool, traced: the tool through obs.wrap, the model through
    wrap_openai."""

    def __init__(self, obs: Any, mock: MockLlm, *, default_client: bool = False) -> None:
        self.obs = obs
        self.mock = mock
        self.tool_ran: list[str] = []
        client = wrap_openai(mock.client(is_async=True), obsyra=obs)

        @function_tool
        @obs.wrap(kind="tool")
        def get_weather(city: str) -> str:
            """The current weather in a city."""
            self.tool_ran.append(city)
            return "14°C, light rain"

        if default_client:
            set_default_openai_client(client, use_for_tracing=False)
            model: Any = "gpt-4.1"
        else:
            model = OpenAIResponsesModel(model="gpt-4.1", openai_client=client)
        self.agent = Agent(name="weather", instructions="Answer briefly.", tools=[get_weather], model=model)

    def run(self, streamed: bool):
        @self.obs.trace(name="weather-run")
        async def run() -> str:
            if streamed:
                result = Runner.run_streamed(self.agent, QUESTION)
                async for _event in result.stream_events():
                    pass
                return result.final_output
            return (await Runner.run(self.agent, QUESTION)).final_output

        return run


def assert_recorded(spans: list[dict[str, Any]]) -> None:
    spans = sorted(spans, key=lambda span: (span["startTime"], span.get("sequence") or 0))  # sent as they end
    assert [(span["kind"], span["name"]) for span in spans] == [
        ("agent", "weather-run"), ("llm", "chat gpt-4.1"), ("tool", "get_weather"), ("llm", "chat gpt-4.1"),
    ]
    root, ask, tool, answer = spans
    assert {ask["parentSpanId"], tool["parentSpanId"], answer["parentSpanId"]} == {root["spanId"]}
    assert ask["provider"] == "openai" and ask["model"] == "gpt-4.1"
    assert ask["input"]["model"] == "gpt-4.1" and ask["input"]["input"][0]["content"] == QUESTION
    # The Agents SDK's User-Agent, and the raw-response header of a streamed call, are transport options.
    assert "extra_headers" not in ask["input"]
    assert ask["output"] == [{"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "get_weather",
                              "arguments": '{"city":"Oslo"}', "status": "completed"}]
    assert (ask["inputTokens"], ask["outputTokens"]) == (50, 10)
    assert ask["attributes"]["gen_ai.usage.cache_read.input_tokens"] == 20
    assert ask["attributes"]["gen_ai.usage.cache_creation.input_tokens"] == 8
    assert ask["attributes"]["gen_ai.response.id"] == "resp_tool"
    assert tool["input"] == ["Oslo"] and tool["output"] == "14°C, light rain"
    assert answer["output"][0]["content"][0]["text"] == ANSWER
    # The second request carries the tool call and its result back to the model.
    sent = answer["input"]["input"]
    assert any(item.get("type") == "function_call_output" and item.get("call_id") == "call_1" for item in sent)


@pytest.mark.parametrize("streamed", [False, True], ids=["run", "run_streamed"])
async def test_a_run_records_llm_and_tool_spans(streamed: bool) -> None:
    obs, transport = make_trace()
    weather = WeatherAgent(obs, scripted(streamed, tool_call_response(), answer_response()))
    assert await weather.run(streamed)() == ANSWER
    assert obs.flush(5)
    assert_recorded(transport.spans)
    assert weather.tool_ran == ["Oslo"]


async def test_set_default_openai_client_is_traced() -> None:
    before = _openai_shared.get_default_openai_client()
    try:
        obs, transport = make_trace()
        weather = WeatherAgent(obs, scripted(False, tool_call_response(), answer_response()), default_client=True)
        assert await weather.run(False)() == ANSWER
        assert obs.flush(5)
        assert_recorded(transport.spans)
    finally:
        _openai_shared._default_openai_client = before


async def record(streamed: bool) -> tuple[Any, Any]:
    obs, _ = make_trace()
    weather = WeatherAgent(obs, scripted(streamed, tool_call_response(), answer_response()))
    recorded = await obs.arecord(weather.run(streamed))
    assert recorded.outcome.ok, recorded.outcome.error
    return obs, recorded.cassette


@pytest.mark.parametrize("streamed", [False, True], ids=["run", "run_streamed"])
async def test_replay_from_the_tool_serves_the_first_llm_call(streamed: bool) -> None:
    obs, cassette = await record(streamed)
    tool = next(span for span in cassette["spans"] if span["kind"] == "tool")
    # Only the call after the tool reaches the model.
    weather = WeatherAgent(obs, scripted(streamed, answer_response()))
    result = await obs.areplay(weather.run(streamed), cassette=cassette, from_span_id=tool["spanId"])
    assert result.outcome.value == ANSWER
    assert result.divergences == [] and result.reached_replay_point is True
    assert result.calls["cached"] == 1
    assert weather.tool_ran == ["Oslo"] and len(weather.mock.requests) == 1


@pytest.mark.parametrize("streamed", [False, True], ids=["run", "run_streamed"])
async def test_replay_from_the_last_llm_call_serves_the_tool_too(streamed: bool) -> None:
    obs, cassette = await record(streamed)
    last = [span for span in cassette["spans"] if span["kind"] == "llm"][-1]
    weather = WeatherAgent(obs, scripted(streamed, answer_response()))
    result = await obs.areplay(weather.run(streamed), cassette=cassette, from_span_id=last["spanId"])
    assert result.outcome.value == ANSWER
    assert result.divergences == [] and result.calls["cached"] == 2
    assert weather.tool_ran == [] and len(weather.mock.requests) == 1


@pytest.mark.parametrize("streamed", [False, True], ids=["run", "run_streamed"])
async def test_a_cassette_test_of_a_run_passes_offline(streamed: bool, tmp_path) -> None:
    cassette = tmp_path / "weather.json"
    obs, _ = make_trace()
    recording = WeatherAgent(obs, scripted(streamed, tool_call_response(), answer_response()))
    run = await acassette_test(recording.run(streamed), cassette, obsyra=obs, record="all")
    assert run.mode == "recorded" and cassette.exists()

    # A client with no replies: any request fails the test.
    offline = WeatherAgent(obs, MockLlm("openai"))
    run = await acassette_test(offline.run(streamed), cassette, obsyra=obs)
    assert run.mode == "replayed"
    assert run.replay.outcome.value == ANSWER and run.replay.calls["cached"] == 3
    assert offline.mock.requests == [] and offline.tool_ran == []


async def test_a_recording_from_another_openai_agents_version_still_matches() -> None:
    """The Agents SDK names its version in the User-Agent it sends; headers are not recorded, so a cassette
    survives an upgrade (as long as what it sends the model stays the same)."""
    obs, cassette = await record(False)
    offline = WeatherAgent(obs, MockLlm("openai"))
    offline.agent.model_settings = ModelSettings(extra_headers={"User-Agent": "Agents/Python 0.0.1"})
    result = await obs.areplay(offline.run(False), cassette=cassette)
    assert result.outcome.value == ANSWER and result.divergences == []
    assert result.calls["cached"] == 3 and offline.mock.requests == []
