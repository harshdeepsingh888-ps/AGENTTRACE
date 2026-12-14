from __future__ import annotations

import asyncio
import threading

import pytest

from agenttrace import AgentTrace
from helpers import make_trace, spans_by_name


def test_context_managers_build_a_tree_with_sequences() -> None:
    at, transport = make_trace()
    with at.trace("root", input={"q": "hi"}) as root:
        with at.span("child", kind="tool", input=[1, 2]) as child:
            child.set_output({"ok": True})
            child.set_usage(input_tokens=3, output_tokens=4.6, cost_usd=0.5)
            child.set_model("gpt-4o", "openai")
            child.set_attributes({"custom": "x"})
        with at.span("second"):
            pass
    assert at.flush(5)
    spans = spans_by_name(transport)
    assert spans["root"]["kind"] == "agent" and spans["root"]["sequence"] == 0
    assert "parentSpanId" not in spans["root"]
    assert spans["root"]["input"] == {"q": "hi"}
    child_span = spans["child"]
    assert child_span["parentSpanId"] == root.span_id
    assert child_span["traceId"] == root.trace_id
    assert child_span["sequence"] == 1 and spans["second"]["sequence"] == 2
    assert child_span["kind"] == "tool" and child_span["status"] == "ok"
    assert child_span["output"] == {"ok": True}
    assert child_span["inputTokens"] == 3 and child_span["outputTokens"] == 5
    assert child_span["costUsd"] == 0.5
    assert child_span["model"] == "gpt-4o" and child_span["provider"] == "openai"
    assert child_span["attributes"] == {"custom": "x", "agenttrace.output.source": "set_output"}
    assert spans["second"]["kind"] == "function"
    assert child_span["startTime"].endswith("Z") and len(child_span["startTime"]) == 24


def test_errors_are_recorded_and_reraised() -> None:
    at, transport = make_trace()
    with pytest.raises(ValueError, match="boom"), at.trace("fails"):
        raise ValueError("boom")
    at.flush(5)
    span = transport.spans[0]
    assert span["status"] == "error"
    assert span["error"]["type"] == "ValueError"
    assert span["error"]["message"] == "boom"
    assert "Traceback" in span["error"]["stack"]


def test_decorators_record_arguments_and_return_values() -> None:
    at, transport = make_trace()

    @at.span(kind="tool")
    def get_weather(city: str, unit: str = "c") -> dict:
        return {"city": city, "temp": 21.0}

    @at.wrap
    def plain(x: int) -> int:
        return x * 2

    @at.trace
    def agent(question: str) -> str:
        get_weather("Paris", unit="f")
        plain(2)
        assert at.current_span().span_id != "0" * 16
        return "done"

    assert agent("weather?") == "done"
    assert agent.__name__ == "agent"
    at.flush(5)
    spans = spans_by_name(transport)
    assert spans["agent"]["input"] == ["weather?"] and spans["agent"]["output"] == "done"
    assert spans["get_weather"]["input"] == ["Paris", {"unit": "f"}]
    assert spans["get_weather"]["output"] == {"city": "Paris", "temp": 21}
    assert spans["get_weather"]["kind"] == "tool"
    assert spans["plain"]["input"] == [2] and spans["plain"]["output"] == 4
    assert spans["plain"]["parentSpanId"] == spans["agent"]["spanId"]
    assert "agenttrace.output.source" not in spans["agent"].get("attributes", {})


async def test_async_decorators_and_context_managers_follow_await() -> None:
    at, transport = make_trace()

    @at.span(kind="retrieval")
    async def search(query: str) -> list[str]:
        await asyncio.sleep(0)
        return [query]

    @at.trace("async agent")
    async def agent() -> int:
        results = await asyncio.gather(search("a"), search("b"))
        async with at.span("inner") as span:
            span.set_output("x")
        return len(results)

    assert await agent() == 2
    at.flush(5)
    spans = transport.spans
    root = next(s for s in spans if s["name"] == "async agent")
    assert sorted(s["sequence"] for s in spans) == [0, 1, 2, 3]
    for span in spans:
        if span is not root:
            assert span["parentSpanId"] == root["spanId"]
            assert span["traceId"] == root["traceId"]


def test_threads_start_without_an_active_span() -> None:
    at, _transport = make_trace()
    seen = []
    with at.trace("main"):
        thread = threading.Thread(target=lambda: seen.append(at.current_span().span_id))
        thread.start()
        thread.join()
    assert seen == ["0" * 16]


def test_disabled_without_api_key_runs_everything(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("AGENTTRACE_API_KEY", raising=False)
    problems = []
    at = AgentTrace(logger=problems.append)
    with at.trace("x") as span:
        span.set_output(1)
        assert span.trace_id == "0" * 32

    @at.wrap
    def f(x):
        return x + 1

    assert f(1) == 2
    assert at.flush() is True
    assert [p.type for p in problems] == ["disabled"]
    assert at.stats().exported_spans == 0


def test_environment_variables_configure_the_sdk() -> None:
    at = AgentTrace(_deps={"env": {"AGENTTRACE_API_KEY": "k", "AGENTTRACE_BASE_URL": "http://h:1/"}})
    assert at.tracer.config.enabled and at.tracer.config.endpoint == "http://h:1/v1/spans"


def test_handle_calls_after_end_are_ignored_and_reported() -> None:
    problems = []
    at, transport = make_trace(problems=problems)
    with at.trace("x") as span:
        pass
    span.set_output("late")
    at.flush(5)
    assert "output" not in transport.spans[0]
    assert [p.type for p in problems] == ["span_already_ended"]


def test_capture_content_false_records_no_payloads() -> None:
    at, transport = make_trace(capture_content=False)
    with at.trace("x", input="secret") as span:
        span.set_output("secret")
    at.flush(5)
    span_json = transport.spans[0]
    assert "input" not in span_json and "output" not in span_json
    assert "attributes" not in span_json


def test_large_payloads_are_truncated_with_a_hash() -> None:
    at, transport = make_trace(max_payload_bytes=1024)
    with at.trace("x", input="a" * 5000):
        pass
    at.flush(5)
    span = transport.spans[0]
    assert span["input"]["agenttrace.truncated"] is True
    assert len(span["input"]["sha256"]) == 64
    assert span["attributes"]["agenttrace.truncated_fields"] == ["input"]


def test_shutdown_stops_recording() -> None:
    at, transport = make_trace()
    with at.trace("before"):
        pass
    assert at.shutdown(5)
    with at.trace("after"):
        pass
    at.flush(5)
    assert [s["name"] for s in transport.spans] == ["before"]


def test_a_span_keeps_at_most_224_of_its_own_attributes_and_counts_the_rest() -> None:
    # The server rejects a span with more than 256 attribute keys, and the whole batch with it.
    at, transport = make_trace()
    many = {f"user.{index}": index for index in range(300)}
    with at.trace("agent", attributes=many) as root:
        root.set_attributes({"user.late": True})
    assert at.flush(5)
    (span,) = transport.spans
    attributes = span["attributes"]
    assert attributes["user.0"] == 0
    assert attributes["user.223"] == 223
    assert "user.224" not in attributes
    assert "user.late" not in attributes
    assert attributes["agenttrace.dropped_attributes"] == 77
    assert len(attributes) == 225


def test_the_attribute_cut_keeps_the_same_keys_as_typescript() -> None:
    # JavaScript puts integer-like keys first, in numeric order; the cut follows that order.
    at, transport = make_trace()
    many: dict[str, int] = {f"k{index}": index for index in range(224)}
    many["7"] = 7
    many["3"] = 3
    with at.trace("agent", attributes=many):
        pass
    assert at.flush(5)
    attributes = transport.spans[0]["attributes"]
    assert list(attributes)[:2] == ["3", "7"]
    assert "k221" in attributes and "k222" not in attributes
    assert attributes["agenttrace.dropped_attributes"] == 2


def test_224_attributes_are_kept_whole() -> None:
    at, transport = make_trace()
    with at.trace("agent", attributes={f"k{index}": index for index in range(224)}):
        pass
    assert at.flush(5)
    attributes = transport.spans[0]["attributes"]
    assert len(attributes) == 224
    assert "agenttrace.dropped_attributes" not in attributes
