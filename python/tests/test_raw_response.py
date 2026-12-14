"""with_raw_response and with_streaming_response: the providers' raw-response APIs, recorded and served.

Both call the wrapped create() with an X-Stainless-Raw-Response header and hand back the raw HTTP response; the
usual value comes from its parse(). The OpenAI Agents SDK streams through with_streaming_response.
"""

from __future__ import annotations

import pytest

from agenttrace import wrap_anthropic, wrap_openai
from helpers import make_trace
from llm_helpers import MockLlm, anthropic_message, chat_completion, response_object

MESSAGES = [{"role": "user", "content": "Weather?"}]


def llm_spans(at, transport) -> list[dict]:
    assert at.flush(5)
    return [span for span in transport.spans if span["kind"] == "llm"]


def response_events(text: str = "Hello") -> list[dict]:
    return [
        {"type": "response.created", "sequence_number": 0,
         "response": {**response_object(), "status": "in_progress", "output": [], "usage": None}},
        {"type": "response.output_text.delta", "sequence_number": 1, "item_id": "msg_1", "output_index": 0,
         "content_index": 0, "delta": text, "logprobs": []},
        {"type": "response.completed", "sequence_number": 2, "response": response_object(text)},
    ]


def test_with_raw_response_records_the_parsed_response_and_the_plain_input() -> None:
    at, transport = make_trace()
    mock = MockLlm("openai").json(chat_completion())
    client = wrap_openai(mock.client(), agent_trace=at)
    with at.trace("agent"):
        raw = client.chat.completions.with_raw_response.create(model="gpt-4o-mini", messages=MESSAGES)
        assert raw.headers.get("content-type") == "application/json"
        completion = raw.parse()
    assert type(completion).__name__ == "ChatCompletion"
    (span,) = llm_spans(at, transport)
    assert span["status"] == "ok"
    # The raw-response header is how the call was made, not what was asked: it is left out of the input.
    assert span["input"] == {"model": "gpt-4o-mini", "messages": MESSAGES}
    assert span["output"] == {"role": "assistant", "content": "Sunny, 21°C"}
    assert span["inputTokens"] == 12 and span["outputTokens"] == 5


def test_transport_options_are_not_recorded_and_extra_body_is() -> None:
    at, transport = make_trace()
    mock = MockLlm("openai").json(chat_completion())
    client = wrap_openai(mock.client(), agent_trace=at)
    with at.trace("agent"):
        client.chat.completions.with_raw_response.create(
            model="gpt-4o-mini", messages=MESSAGES, extra_headers={"X-Team": "weather"},
            extra_query={"debug": "1"}, timeout=30, extra_body={"metadata": {"team": "weather"}},
        ).parse()
    (span,) = llm_spans(at, transport)
    # How the call was sent is not recorded, as in the TypeScript SDK; what the model receives is.
    assert span["input"] == {
        "model": "gpt-4o-mini", "messages": MESSAGES, "extra_body": {"metadata": {"team": "weather"}}
    }
    assert "debug=1" in mock.requests[0]["url"]


def test_a_raw_response_never_parsed_sends_no_span() -> None:
    at, transport = make_trace()
    client = wrap_openai(MockLlm("openai").json(chat_completion()).client(), agent_trace=at)
    with at.trace("agent"):
        client.chat.completions.with_raw_response.create(model="gpt-4o-mini", messages=MESSAGES)
    assert llm_spans(at, transport) == []


def test_with_streaming_response_records_a_stream() -> None:
    at, transport = make_trace()
    client = wrap_openai(MockLlm("openai").sse(response_events("Hello")).client(), agent_trace=at)
    with (
        at.trace("agent"),
        client.responses.with_streaming_response.create(model="gpt-4.1", input="hi", stream=True) as raw,
    ):
        events = list(raw.parse())
    assert events[-1].type == "response.completed"
    (span,) = llm_spans(at, transport)
    assert span["output"][0]["content"][0]["text"] == "Hello"
    assert span["inputTokens"] == 7 and span["attributes"]["gen_ai.response.id"] == "resp_1"
    assert "extra_headers" not in span["input"]


async def test_async_with_streaming_response_records_a_stream() -> None:
    at, transport = make_trace()
    client = wrap_openai(MockLlm("openai").sse(response_events("Hello")).client(is_async=True), agent_trace=at)
    with at.trace("agent"):
        async with client.responses.with_streaming_response.create(
            model="gpt-4.1", input="hi", stream=True
        ) as raw:
            events = [event async for event in await raw.parse()]
    assert events[-1].type == "response.completed"
    (span,) = llm_spans(at, transport)
    assert span["output"][0]["content"][0]["text"] == "Hello"


async def test_async_with_raw_response_parses_synchronously() -> None:
    at, transport = make_trace()
    client = wrap_openai(MockLlm("openai").json(response_object("Hi")).client(is_async=True), agent_trace=at)
    with at.trace("agent"):
        raw = await client.responses.with_raw_response.create(model="gpt-4.1", input="hi")
        response = raw.parse()
    assert response.output_text == "Hi"
    (span,) = llm_spans(at, transport)
    assert span["output"][0]["content"][0]["text"] == "Hi"


def test_anthropic_with_raw_response() -> None:
    at, transport = make_trace()
    client = wrap_anthropic(MockLlm("anthropic").json(anthropic_message()).client(), agent_trace=at)
    with at.trace("agent"):
        message = client.messages.with_raw_response.create(
            model="claude-sonnet-4-5", max_tokens=100, messages=MESSAGES
        ).parse()
    assert message.content[0].text == "Sunny in Paris."
    (span,) = llm_spans(at, transport)
    assert span["provider"] == "anthropic" and span["inputTokens"] == 113
    assert "extra_headers" not in span["input"]


def record(call, replies, is_async=False):
    at, _ = make_trace()
    mock = MockLlm("openai")
    for reply in replies:
        reply(mock)
    client = wrap_openai(mock.client(is_async), agent_trace=at)
    rec = (at.arecord if is_async else at.record)(at.trace("agent")(lambda: call(client)))
    return at, rec


def test_a_plain_call_is_served_to_with_raw_response() -> None:
    at, rec = record(
        lambda c: c.chat.completions.create(model="gpt-4o-mini", messages=MESSAGES),
        [lambda m: m.json(chat_completion())],
    )
    assert rec.outcome.ok
    offline = MockLlm("openai")
    client = wrap_openai(offline.client(), agent_trace=at)

    def agent():
        raw = client.chat.completions.with_raw_response.create(model="gpt-4o-mini", messages=MESSAGES)
        assert raw.request_id is None and raw.status_code == 200 and raw.headers == {}
        return raw.parse()

    result = at.replay(at.trace("agent")(agent), cassette=rec.cassette)
    assert offline.requests == []
    assert result.divergences == [] and result.calls["cached"] == 1
    assert result.outcome.value.choices[0].message.content == "Sunny, 21°C"


async def test_with_streaming_response_is_served_as_a_stream() -> None:
    async def call(client):
        async with client.responses.with_streaming_response.create(
            model="gpt-4.1", input="hi", stream=True
        ) as raw:
            return [event async for event in await raw.parse()]

    at, _ = make_trace()
    mock = MockLlm("openai").sse(response_events("Hello"))
    client = wrap_openai(mock.client(is_async=True), agent_trace=at)
    rec = await at.arecord(at.trace("agent")(lambda: call(client)))
    assert rec.outcome.ok, rec.outcome.error
    offline = MockLlm("openai")
    client = wrap_openai(offline.client(is_async=True), agent_trace=at)
    result = await at.areplay(at.trace("agent")(lambda: call(client)), cassette=rec.cassette)
    assert offline.requests == []
    assert result.divergences == [] and result.calls["cached"] == 1
    events = result.outcome.value
    assert type(events[-1]).__name__ == "ResponseCompletedEvent"
    assert events[-1].response.output_text == "Hello"


@pytest.mark.parametrize("is_async", [False, True])
def test_a_served_raw_response_closes(is_async: bool) -> None:
    from agenttrace.llm._common import ServedRawResponse

    served = ServedRawResponse("value", async_parse=is_async)
    if is_async:
        import asyncio

        assert asyncio.run(served.parse()) == "value"
        asyncio.run(served.close())
    else:
        assert served.parse() == "value"
        served.close()
    assert served.is_closed
