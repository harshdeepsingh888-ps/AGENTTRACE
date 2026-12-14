"""fixtures/contract/llm-usage.json: provider replies and the llm span both SDKs must record.

packages/sdk/test/contract-llm-usage.test.ts runs the same cases. Each reply goes through the real
openai or anthropic client over a mock HTTP transport, so the usage field paths are the ones the
real client hands back; the call is then replayed with no network, and the served usage must carry
the same cached token counts, cache split, service tier and speed.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from agenttrace import wrap_anthropic, wrap_openai
from helpers import make_trace
from llm_helpers import MockLlm

FIXTURE = Path(__file__).resolve().parents[2] / "fixtures" / "contract" / "llm-usage.json"
CASES = json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]
#: Attributes a served call's span must not have: it spent nothing, so there is nothing to price.
USAGE_DETAIL_KEYS = (
    "gen_ai.usage.cache_read.input_tokens",
    "gen_ai.usage.cache_creation.input_tokens",
    "anthropic.usage.cache_creation.ephemeral_5m_input_tokens",
    "anthropic.usage.cache_creation.ephemeral_1h_input_tokens",
    "openai.usage.cache_creation.ttl_30m_input_tokens",
    "openai.usage.cache_creation.ttl_12h_input_tokens",
    "agenttrace.llm.service_tier",
    "agenttrace.llm.speed",
)


def as_json(value: Any) -> Any:
    """A provider model as the JSON it was built from (fields it was not given left out)."""
    dump = getattr(value, "model_dump", None)
    return dump(mode="json", exclude_unset=True) if callable(dump) else value


def call_and_read_usage(case: dict[str, Any], mock: MockLlm, at: Any) -> dict[str, Any]:
    """Makes the case's call through a wrapped real client; returns what the client handed back: the
    usage, and OpenAI's service_tier (Anthropic's is in the usage)."""
    request = case["request"]
    streaming = request.get("stream") is True
    if case["api"] == "anthropic.messages":
        client = wrap_anthropic(mock.client(), agent_trace=at)
        if not streaming:
            return {"usage": as_json(client.messages.create(**request).usage)}
        usage: dict[str, Any] = {}
        for event in client.messages.create(**request):
            if event.type == "message_start":
                usage.update(as_json(event.message.usage))
            elif event.type == "message_delta":
                usage.update(as_json(event.usage))
        return {"usage": usage}
    client = wrap_openai(mock.client(), agent_trace=at)
    if case["api"] == "openai.chat":
        if not streaming:
            completion = client.chat.completions.create(**request)
            return {"usage": as_json(completion.usage), "service_tier": completion.service_tier}
        last = None
        tier = None
        for chunk in client.chat.completions.create(**request):
            last = chunk.usage or last
            tier = chunk.service_tier or tier
        return {"usage": as_json(last), "service_tier": tier}
    if not streaming:
        response = client.responses.create(**request)
        return {"usage": as_json(response.usage), "service_tier": response.service_tier}
    final = None
    for event in client.responses.create(**request):
        if event.type == "response.completed":
            final = event.response
    return {"usage": as_json(final.usage if final else None), "service_tier": final.service_tier if final else None}


def reply(case: dict[str, Any], mock: MockLlm) -> MockLlm:
    if "json" in case["reply"]:
        return mock.json(case["reply"]["json"])
    if case["api"] == "openai.responses":
        # No [DONE] after a Responses API stream.
        text = "".join(f"data: {json.dumps(event)}\n\n" for event in case["reply"]["sse"])
        mock.replies.append(
            lambda: mock.http.Response(200, content=text.encode(), headers={"content-type": "text/event-stream"})
        )
        return mock
    return mock.sse(case["reply"]["sse"])


def assert_includes(actual: Any, expected: dict[str, Any], path: str = "usage") -> None:
    assert isinstance(actual, dict), f"{path} is not an object: {actual!r}"
    for key, value in expected.items():
        if isinstance(value, dict):
            assert_includes(actual.get(key), value, f"{path}.{key}")
        else:
            assert actual.get(key) == value, f"{path}.{key}: {actual.get(key)!r} != {value!r}"


def llm_span(spans: list[dict[str, Any]], trace_id: str | None = None) -> dict[str, Any]:
    found = [s for s in spans if s["kind"] == "llm" and (trace_id is None or s["traceId"] == trace_id)]
    assert len(found) == 1, f"expected one llm span, got {len(found)}"
    return found[0]


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_llm_usage_contract(case: dict[str, Any]) -> None:
    provider = case["api"].split(".")[0]
    at, transport = make_trace()
    mock = reply(case, MockLlm(provider))
    rec = at.record(at.trace("agent")(lambda: call_and_read_usage(case, mock, at)))
    assert rec.outcome.ok, rec.outcome.error
    assert at.flush(5)
    span = llm_span(transport.spans)
    expected = case["expected"]
    assert span["provider"] == expected["provider"]
    assert span["model"] == expected["model"]
    assert span["inputTokens"] == expected["inputTokens"]
    assert span["outputTokens"] == expected["outputTokens"]
    assert span.get("attributes", {}) == expected["attributes"]

    # Replayed: the call is served from the recording, with the same cache counts.
    offline = MockLlm(provider)
    result = at.replay(at.trace("agent")(lambda: call_and_read_usage(case, offline, at)), cassette=rec.cassette)
    assert offline.requests == []
    assert result.outcome.ok, result.outcome.error
    assert result.calls["cached"] == 1
    served = result.outcome.value["usage"]
    assert_includes(served, case["servedUsage"])
    for key in case["servedUsageAbsent"]:
        value: Any = served
        for part in key.split("."):  # A dotted key names a nested field.
            value = value.get(part) if isinstance(value, dict) else None
        assert value is None, f"served usage has {key}"
    if "servedServiceTier" in case:
        assert result.outcome.value.get("service_tier") == case["servedServiceTier"]

    # The served call's own span spent nothing: no tokens, and none of the details that price them.
    assert at.flush(5)
    replayed = llm_span(transport.spans, result.trace_id)
    assert replayed.get("inputTokens") is None and replayed.get("outputTokens") is None
    for key in USAGE_DETAIL_KEYS:
        assert key not in replayed.get("attributes", {})
