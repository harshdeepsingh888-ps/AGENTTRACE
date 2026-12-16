from __future__ import annotations

import openai
import pytest

from helpers import make_trace
from llm_helpers import (
    MockLlm,
    anthropic_events,
    anthropic_message,
    chat_chunks,
    chat_completion,
    response_object,
)
from reincarn8 import wrap_anthropic, wrap_openai


def llm_spans(r8, transport) -> list[dict]:
    assert r8.flush(5)
    return [span for span in transport.spans if span["kind"] == "llm"]


def test_openai_chat_completion_is_recorded_and_returned_unchanged() -> None:
    r8, transport = make_trace()
    mock = MockLlm("openai").json(chat_completion())
    client = wrap_openai(mock.client(), reincarn8=r8)
    with r8.trace("agent") as root:
        response = client.chat.completions.create(
            model="gpt-4o-mini", messages=[{"role": "user", "content": "Weather?"}], temperature=0.2
        )
    assert type(response).__name__ == "ChatCompletion"
    assert response.choices[0].message.content == "Sunny, 21°C"
    (span,) = llm_spans(r8, transport)
    assert span["name"] == "chat gpt-4o-mini"
    assert span["parentSpanId"] == root.span_id
    assert span["input"] == {"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "Weather?"}],
                             "temperature": 0.2}
    assert span["output"] == {"role": "assistant", "content": "Sunny, 21°C"}
    assert span["model"] == "gpt-4o-mini-2024-07-18" and span["provider"] == "openai"
    assert span["inputTokens"] == 12 and span["outputTokens"] == 5
    assert span["attributes"] == {"gen_ai.response.id": "chatcmpl-1", "gen_ai.response.finish_reasons": ["stop"]}


def test_wrapping_twice_records_once_and_returns_the_same_client() -> None:
    r8, transport = make_trace()
    mock = MockLlm("openai").json(chat_completion())
    client = mock.client()
    assert wrap_openai(wrap_openai(client, reincarn8=r8), reincarn8=r8) is client
    client.chat.completions.create(model="m", messages=[])
    assert len(llm_spans(r8, transport)) == 1


def test_openai_stream_is_observed_and_stays_the_providers_stream() -> None:
    r8, transport = make_trace()
    mock = MockLlm("openai").sse(chat_chunks())
    client = wrap_openai(mock.client(), reincarn8=r8)
    stream = client.chat.completions.create(
        model="gpt-4o-mini", messages=[], stream=True, stream_options={"include_usage": True}
    )
    assert isinstance(stream, openai.Stream)
    chunks = list(stream)
    assert len(chunks) == 8 and type(chunks[0]).__name__ == "ChatCompletionChunk"
    (span,) = llm_spans(r8, transport)
    assert span["output"] == {
        "role": "assistant",
        "content": "Let me check.",
        "tool_calls": [{"id": "call_1", "type": "function",
                        "function": {"name": "get_weather", "arguments": '{"city":"Paris"}'}}],
    }
    assert span["inputTokens"] == 20 and span["outputTokens"] == 9
    assert span["attributes"]["gen_ai.response.finish_reasons"] == ["tool_calls"]
    assert "reincarn8.stream.incomplete" not in span["attributes"]


def test_a_stream_closed_early_is_marked_incomplete() -> None:
    r8, transport = make_trace()
    mock = MockLlm("openai").sse(chat_chunks())
    client = wrap_openai(mock.client(), reincarn8=r8)
    with client.chat.completions.create(model="m", messages=[], stream=True) as stream:
        for _chunk in stream:
            break
    (span,) = llm_spans(r8, transport)
    assert span["status"] == "ok"
    assert span["attributes"]["reincarn8.stream.incomplete"] is True
    assert span["output"]["content"] == ""


async def test_async_openai_calls_and_streams() -> None:
    r8, transport = make_trace()
    mock = MockLlm("openai").json(chat_completion("async")).sse(chat_chunks())
    client = wrap_openai(mock.client(is_async=True), reincarn8=r8)
    response = await client.chat.completions.create(model="m", messages=[])
    assert response.choices[0].message.content == "async"
    stream = await client.chat.completions.create(model="m", messages=[], stream=True)
    assert isinstance(stream, openai.AsyncStream)
    texts = [chunk.choices[0].delta.content async for chunk in stream if chunk.choices]
    assert "".join(t or "" for t in texts) == "Let me check."
    first, second = llm_spans(r8, transport)
    assert first["output"]["content"] == "async"
    assert second["output"]["tool_calls"][0]["function"]["arguments"] == '{"city":"Paris"}'


def test_provider_errors_are_recorded_and_raised() -> None:
    r8, transport = make_trace()
    mock = MockLlm("openai").json({"error": {"message": "bad model", "type": "invalid_request_error"}}, 400)
    client = wrap_openai(mock.client(), reincarn8=r8)
    with pytest.raises(openai.BadRequestError):
        client.chat.completions.create(model="nope", messages=[])
    (span,) = llm_spans(r8, transport)
    assert span["status"] == "error" and span["error"]["type"] == "BadRequestError"


def test_openai_responses_api() -> None:
    r8, transport = make_trace()
    events = [
        {"type": "response.created", "sequence_number": 0,
         "response": {**response_object(), "status": "in_progress", "output": [], "usage": None}},
        {"type": "response.output_text.delta", "sequence_number": 1, "item_id": "msg_1", "output_index": 0,
         "content_index": 0, "delta": "Hel", "logprobs": []},
        {"type": "response.completed", "sequence_number": 2, "response": response_object("Hello")},
    ]
    mock = MockLlm("openai").json(response_object("Hi")).sse(events)
    client = wrap_openai(mock.client(), reincarn8=r8)
    response = client.responses.create(model="gpt-4.1", input="Say hi")
    assert response.output_text == "Hi"
    list(client.responses.create(model="gpt-4.1", input="Say hi", stream=True))
    plain, streamed = llm_spans(r8, transport)
    assert plain["output"][0]["content"][0]["text"] == "Hi"
    assert plain["inputTokens"] == 7 and plain["attributes"]["gen_ai.response.finish_reasons"] == ["completed"]
    assert streamed["output"][0]["content"][0]["text"] == "Hello"
    assert streamed["attributes"]["gen_ai.response.id"] == "resp_1"


def test_anthropic_message_with_cache_usage() -> None:
    r8, transport = make_trace()
    mock = MockLlm("anthropic").json(anthropic_message())
    client = wrap_anthropic(mock.client(), reincarn8=r8)
    message = client.messages.create(model="claude-sonnet-4-5", max_tokens=100,
                                     messages=[{"role": "user", "content": "Weather?"}])
    assert type(message).__name__ == "Message" and message.content[0].text == "Sunny in Paris."
    (span,) = llm_spans(r8, transport)
    assert span["provider"] == "anthropic" and span["name"] == "chat claude-sonnet-4-5"
    assert span["output"] == {"role": "assistant", "content": [{"type": "text", "text": "Sunny in Paris."}]}
    assert span["inputTokens"] == 113 and span["outputTokens"] == 6
    assert span["attributes"]["gen_ai.usage.cache_read.input_tokens"] == 100
    assert span["attributes"]["gen_ai.usage.cache_creation.input_tokens"] == 3
    assert span["attributes"]["gen_ai.response.finish_reasons"] == ["end_turn"]


def test_anthropic_stream_keeps_the_tool_input_json_text() -> None:
    r8, transport = make_trace()
    mock = MockLlm("anthropic").sse(anthropic_events())
    client = wrap_anthropic(mock.client(), reincarn8=r8)
    events = list(client.messages.create(model="claude-sonnet-4-5", max_tokens=100, messages=[], stream=True))
    assert len(events) == 11
    (span,) = llm_spans(r8, transport)
    assert span["output"] == {"role": "assistant", "content": [
        {"type": "text", "text": "Checking weather."},
        {"type": "tool_use", "id": "toolu_1", "name": "get_weather", "input": {"city": "Paris"},
         "reincarn8.input_json": '{"city": "Paris"}'},
    ]}
    assert not any(key.startswith("reincarn8.anthropic") for key in span["attributes"])
    assert span["inputTokens"] == 15 and span["outputTokens"] == 30
    assert span["attributes"]["gen_ai.response.finish_reasons"] == ["tool_use"]


async def test_async_anthropic_stream() -> None:
    r8, transport = make_trace()
    mock = MockLlm("anthropic").sse(anthropic_events())
    client = wrap_anthropic(mock.client(is_async=True), reincarn8=r8)
    stream = await client.messages.create(model="claude-sonnet-4-5", max_tokens=100, messages=[], stream=True)
    count = 0
    async for _event in stream:
        count += 1
    assert count == 11
    (span,) = llm_spans(r8, transport)
    assert span["output"]["content"][1]["input"] == {"city": "Paris"}


def test_untraced_when_the_sdk_is_disabled() -> None:
    from reincarn8 import Reincarn8

    r8 = Reincarn8(enabled=False, logger=lambda p: None)
    mock = MockLlm("openai").json(chat_completion())
    client = wrap_openai(mock.client(), reincarn8=r8)
    assert client.chat.completions.create(model="m", messages=[]).id == "chatcmpl-1"


def test_llm_calls_are_captured_by_record_without_a_server() -> None:
    from reincarn8 import Reincarn8

    r8 = Reincarn8(enabled=False, logger=lambda p: None)
    client = wrap_openai(MockLlm("openai").json(chat_completion()).client(), reincarn8=r8)
    result = r8.record(r8.trace("agent")(lambda: client.chat.completions.create(model="m", messages=[])))
    assert [span["kind"] for span in result.cassette["spans"]] == ["agent", "llm"]
