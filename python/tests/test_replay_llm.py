"""Served LLM calls: rebuilt in the provider's shapes, with no HTTP request."""

from __future__ import annotations

import openai

from agenttrace import wrap_anthropic, wrap_openai
from helpers import make_trace
from llm_helpers import MockLlm, anthropic_events, anthropic_message, chat_chunks, chat_completion, response_object


def record_then_replay(provider: str, replies, call, is_async: bool = False):
    """Records `call(client)` with the given replies, then replays it with a client that has none."""
    at, _ = make_trace()
    recording = MockLlm(provider)
    for reply in replies:
        reply(recording)
    wrap = wrap_openai if provider == "openai" else wrap_anthropic
    client = wrap(recording.client(is_async), agent_trace=at)
    agent = at.trace("agent")(lambda: call(client))
    rec = at.record(agent)
    assert rec.outcome.ok, rec.outcome.error
    offline = MockLlm(provider)
    client = wrap(offline.client(is_async), agent_trace=at)
    agent = at.trace("agent")(lambda: call(client))
    result = at.replay(agent, cassette=rec.cassette)
    assert offline.requests == []
    return rec, result


def test_chat_completion_is_served_as_a_chat_completion() -> None:
    def call(client):
        response = client.chat.completions.create(model="gpt-4o-mini", messages=[{"role": "user", "content": "x"}])
        return response

    _rec, result = record_then_replay("openai", [lambda m: m.json(chat_completion())], call)
    served = result.outcome.value
    assert result.divergences == [] and result.calls["cached"] == 1
    assert type(served).__name__ == "ChatCompletion"
    assert served.id == "chatcmpl-1" and served.model == "gpt-4o-mini-2024-07-18"
    assert served.choices[0].message.content == "Sunny, 21°C" and served.choices[0].finish_reason == "stop"
    assert served.usage.prompt_tokens == 12 and served.usage.total_tokens == 17


def test_chat_stream_is_served_as_chunks() -> None:
    def call(client):
        stream = client.chat.completions.create(
            model="gpt-4o-mini", messages=[], stream=True, stream_options={"include_usage": True}
        )
        return list(stream)

    _, result = record_then_replay("openai", [lambda m: m.sse(chat_chunks())], call)
    chunks = result.outcome.value
    assert all(type(chunk).__name__ == "ChatCompletionChunk" for chunk in chunks)
    text = "".join(c.choices[0].delta.content or "" for c in chunks if c.choices)
    assert text == "Let me check."
    calls = [tc for c in chunks if c.choices for tc in (c.choices[0].delta.tool_calls or [])]
    assert calls[0].function.arguments == '{"city":"Paris"}' and calls[0].id == "call_1"
    assert chunks[-1].usage.completion_tokens == 9
    finish = [c.choices[0].finish_reason for c in chunks if c.choices and c.choices[0].finish_reason]
    assert finish == ["tool_calls"]


def test_responses_are_served_with_output_text() -> None:
    def call(client):
        return client.responses.create(model="gpt-4.1", input="Say hi")

    _, result = record_then_replay("openai", [lambda m: m.json(response_object("Hi"))], call)
    served = result.outcome.value
    assert served.output_text == "Hi" and served.status == "completed" and served.usage.input_tokens == 7


def test_anthropic_message_is_served_as_a_message() -> None:
    def call(client):
        return client.messages.create(model="claude-sonnet-4-5", max_tokens=10, messages=[])

    _, result = record_then_replay("anthropic", [lambda m: m.json(anthropic_message())], call)
    served = result.outcome.value
    assert type(served).__name__ == "Message"
    assert served.content[0].text == "Sunny in Paris." and served.stop_reason == "end_turn"
    assert served.usage.input_tokens == 10 and served.usage.cache_read_input_tokens == 100


def test_anthropic_stream_replays_the_recorded_tool_json_verbatim() -> None:
    def call(client):
        return list(client.messages.create(model="claude-sonnet-4-5", max_tokens=10, messages=[], stream=True))

    _, result = record_then_replay("anthropic", [lambda m: m.sse(anthropic_events())], call)
    events = result.outcome.value
    deltas = [e.delta for e in events if e.type == "content_block_delta"]
    assert [d.partial_json for d in deltas if d.type == "input_json_delta"] == ['{"city": "Paris"}']
    assert "".join(d.text for d in deltas if d.type == "text_delta") == "Checking weather."
    assert events[0].type == "message_start" and events[-1].type == "message_stop"


async def test_async_clients_are_served() -> None:
    at, _ = make_trace()
    recording = MockLlm("openai").json(chat_completion("async")).sse(chat_chunks())
    client = wrap_openai(recording.client(is_async=True), agent_trace=at)

    async def run(client):
        response = await client.chat.completions.create(model="m", messages=[])
        stream = await client.chat.completions.create(model="m", messages=[], stream=True)
        text = "".join([c.choices[0].delta.content or "" async for c in stream if c.choices])
        return response.choices[0].message.content, text

    agent = at.trace("agent")(lambda: run(client))
    rec = await at.arecord(agent)
    offline = MockLlm("openai")
    client = wrap_openai(offline.client(is_async=True), agent_trace=at)
    agent = at.trace("agent")(lambda: run(client))
    result = await at.areplay(agent, cassette=rec.cassette)
    assert result.outcome.value == rec.outcome.value == ("async", "Let me check.")
    assert offline.requests == []


def test_a_recorded_provider_error_is_raised_again() -> None:
    at, _ = make_trace()
    mock = MockLlm("openai").json({"error": {"message": "slow down", "type": "rate_limit"}}, 400)
    client = wrap_openai(mock.client(), agent_trace=at)

    def call():
        try:
            client.chat.completions.create(model="m", messages=[])
        except Exception as error:
            return type(error).__name__
        return "ok"

    rec = at.record(at.trace("agent")(call))
    assert rec.outcome.value == "BadRequestError"
    result = at.replay(at.trace("agent")(call), cassette=rec.cassette)
    assert result.outcome.value == "BadRequestError"
    assert not isinstance(result.outcome.value, openai.BadRequestError)


def test_anthropic_replay_reads_the_typescript_block_key() -> None:
    from agenttrace.llm._anthropic import ADAPTER
    from agenttrace.llm._recorded import RecordedLlmCall

    def call(text: str) -> RecordedLlmCall:
        block = {"type": "tool_use", "id": "t1", "name": "f", "input": {"a": 1}, "agenttrace.input_json": text}
        return RecordedLlmCall(span_id="0" * 16, output={"role": "assistant", "content": [block]}, model="claude",
                               start_time="2026-01-01T00:00:00.000Z")

    message = ADAPTER.replay_response(call('{ "a" : 1 }'), None)
    assert message["content"] == [{"type": "tool_use", "id": "t1", "name": "f", "input": {"a": 1}}]
    events = ADAPTER.replay_events(call('{ "a" : 1 }'), None)
    assert [e["delta"]["partial_json"] for e in events if e["type"] == "content_block_delta"] == ['{ "a" : 1 }']
    events = ADAPTER.replay_events(call('{"a": 2}'), None)  # disagrees with the input: written out again
    assert [e["delta"]["partial_json"] for e in events if e["type"] == "content_block_delta"] == ['{"a":1}']


def test_anthropic_stream_contract_fixture_replays_the_text_byte_for_byte() -> None:
    """fixtures/contract/anthropic-stream-span.json is a streamed Anthropic call recorded in the
    TypeScript SDK's format; its tool input text has spacing, 1.0 and keys out of order."""
    import json
    from pathlib import Path

    fixture = Path(__file__).resolve().parents[2] / "fixtures" / "contract" / "anthropic-stream-span.json"
    cassette = json.loads(fixture.read_text("utf-8"))
    llm = cassette["spans"][1]
    recorded_text = llm["output"]["content"][1]["agenttrace.input_json"]
    at, _ = make_trace()
    offline = MockLlm("anthropic")
    client = wrap_anthropic(offline.client(), agent_trace=at)
    def agent() -> list:
        with at.trace("agent"):  # a root with no input, as the TypeScript recording has
            return list(client.messages.create(**llm["input"]))

    result = at.replay(agent, cassette=cassette)
    assert result.outcome.ok and result.divergences == [] and offline.requests == []
    events = result.outcome.value
    deltas = [e.delta.partial_json for e in events if e.type == "content_block_delta" and
              e.delta.type == "input_json_delta"]
    assert deltas == [recorded_text]
    assert deltas[0].encode() == b'{ "unit" : "celsius",  "city":"Paris" , "days": 1.0 }'
    starts = [e.content_block for e in events if e.type == "content_block_start"]
    for block in starts:
        assert "agenttrace.input_json" not in block.model_dump()
