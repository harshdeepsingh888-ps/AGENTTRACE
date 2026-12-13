"""Cassettes: a recorded trace to replay (packages/sdk/src/replay/cassette.ts).

GET /v1/traces/:traceId/cassette returns one; at.record builds one locally.
"""

from __future__ import annotations

import json
import math
import re
import urllib.error
import urllib.request
from collections.abc import Callable
from typing import Any

from ._replay_session import ReplaySetupError
from ._version import USER_AGENT

CASSETTE_TIMEOUT_SECONDS = 30.0
MAX_LISTED_PROBLEMS = 5
SPAN_KINDS = ("agent", "llm", "tool", "retrieval", "function")
_TRACE_ID = re.compile(r"^[0-9a-f]{32}$")
_SPAN_ID = re.compile(r"^[0-9a-f]{16}$")

#: (url, headers) -> (status, body text). Raises on a network failure.
CassetteFetch = Callable[[str, dict[str, str]], tuple[int, str]]


def is_trace_id(value: Any) -> bool:
    return isinstance(value, str) and _TRACE_ID.match(value) is not None


def is_span_id(value: Any) -> bool:
    return isinstance(value, str) and _SPAN_ID.match(value) is not None


def _nullable_number(value: Any) -> Any:
    if value is None:
        return None
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
        return value
    return ...


def _nullable_text(value: Any) -> Any:
    if value is None or isinstance(value, str):
        return value
    return ...


def _read_span(raw: Any, index: int, problems: list[str]) -> dict[str, Any] | None:
    where = f"spans[{index}]"
    if not isinstance(raw, dict):
        problems.append(f"{where} is not an object")
        return None
    before = len(problems)

    def problem(name: str, rule: str) -> None:
        problems.append(f"{where}.{name} {rule}")

    if not is_span_id(raw.get("spanId")):
        problem("spanId", "must be 16 lowercase hex characters")
    parent = raw.get("parentSpanId")
    if parent is not None and not is_span_id(parent):
        problem("parentSpanId", "must be null or 16 lowercase hex characters")
    if not isinstance(raw.get("name"), str):
        problem("name", "must be a string")
    if raw.get("kind") not in SPAN_KINDS:
        problem("kind", f"must be one of {', '.join(SPAN_KINDS)}")
    sequence = raw.get("sequence")
    if isinstance(sequence, float) and sequence.is_integer():
        sequence = int(sequence)
    if not isinstance(sequence, int) or isinstance(sequence, bool) or sequence < 0:
        problem("sequence", "must be a non-negative integer")
    if not isinstance(raw.get("startTime"), str) or not isinstance(raw.get("endTime"), str):
        problem("startTime/endTime", "must be strings")
    status = raw.get("status")
    if status not in ("ok", "error"):
        problem("status", 'must be "ok" or "error"')
    attributes = raw.get("attributes")
    attributes = {} if attributes is None else attributes
    if not isinstance(attributes, dict):
        problem("attributes", "must be an object")
    error = None
    raw_error = raw.get("error")
    if raw_error is not None:
        if not isinstance(raw_error, dict) or not isinstance(raw_error.get("message"), str):
            problem("error", "must be an object with a message")
        else:
            error = {"message": raw_error["message"]}
            for key in ("type", "stack"):
                if isinstance(raw_error.get(key), str):
                    error[key] = raw_error[key]
    if status == "error" and error is None and len(problems) == before:
        problem("error", "must be present when status is error")
    model = _nullable_text(raw.get("model"))
    provider = _nullable_text(raw.get("provider"))
    if model is ... or provider is ...:
        problem("model/provider", "must be strings or null")
    usage = raw.get("usage") if isinstance(raw.get("usage"), dict) else {}
    tokens = [_nullable_number(usage.get(key)) for key in ("inputTokens", "outputTokens", "costUsd")]
    if any(value is ... for value in tokens):
        problem("usage", "must hold numbers or nulls")
    if len(problems) > before:
        return None
    span: dict[str, Any] = {
        "spanId": raw["spanId"],
        "parentSpanId": parent,
        "name": raw["name"],
        "kind": raw["kind"],
        "sequence": sequence,
        "startTime": raw["startTime"],
        "endTime": raw["endTime"],
        "status": status,
        "attributes": attributes,
        "model": model,
        "provider": provider,
        "usage": {"inputTokens": tokens[0], "outputTokens": tokens[1], "costUsd": tokens[2]},
    }
    if "input" in raw:
        span["input"] = raw["input"]
    if "output" in raw:
        span["output"] = raw["output"]
    if error is not None:
        span["error"] = error
    return span


def validate_cassette(value: Any) -> dict[str, Any]:
    """A checked copy of a cassette; ReplaySetupError(invalid_cassette) if it is not one."""

    def invalid(message: str) -> ReplaySetupError:
        return ReplaySetupError("invalid_cassette", f"Invalid cassette: {message}")

    if not isinstance(value, dict):
        raise invalid("not an object")
    if value.get("format") != "agenttrace.cassette":
        raise invalid('format must be "agenttrace.cassette"')
    if value.get("version") != 1:
        raise invalid(f"version {value.get('version')!r} is not supported; this SDK reads version 1")
    trace = value.get("trace")
    if not isinstance(trace, dict) or not is_trace_id(trace.get("traceId")) or not isinstance(trace.get("name"), str):
        raise invalid("trace must be an object with a traceId (32 lowercase hex characters) and a name")
    raw_spans = value.get("spans")
    if not isinstance(raw_spans, list) or not raw_spans:
        raise invalid("spans must be a non-empty array")
    problems: list[str] = []
    spans = [span for index, raw in enumerate(raw_spans) if (span := _read_span(raw, index, problems)) is not None]
    ids: set[str] = set()
    sequences: set[int] = set()
    for span in spans:
        if span["spanId"] in ids:
            problems.append(f"span {span['spanId']} appears twice")
        if span["sequence"] in sequences:
            problems.append(f"sequence {span['sequence']} appears twice")
        ids.add(span["spanId"])
        sequences.add(span["sequence"])
    if not problems and not any(span["parentSpanId"] is None for span in spans):
        problems.append("no span is a root (parentSpanId null)")
    if problems:
        listed = "; ".join(problems[:MAX_LISTED_PROBLEMS])
        more = f" (and {len(problems) - MAX_LISTED_PROBLEMS} more)" if len(problems) > MAX_LISTED_PROBLEMS else ""
        raise invalid(listed + more)
    spans.sort(key=lambda span: span["sequence"])

    def text(key: str) -> str:
        return trace[key] if isinstance(trace.get(key), str) else ""

    def number(key: str, fallback: Any) -> Any:
        found = trace.get(key)
        return found if isinstance(found, (int, float)) and not isinstance(found, bool) else fallback

    return {
        "format": "agenttrace.cassette",
        "version": 1,
        "exportedAt": value["exportedAt"] if isinstance(value.get("exportedAt"), str) else "",
        "trace": {
            "traceId": trace["traceId"],
            "name": trace["name"],
            "status": "error" if trace.get("status") == "error" else "ok",
            "startedAt": text("startedAt"),
            "endedAt": text("endedAt"),
            "durationMs": number("durationMs", 0),
            "spanCount": number("spanCount", len(spans)),
        },
        "spans": spans,
    }


def urllib_cassette_fetch(url: str, headers: dict[str, str]) -> tuple[int, str]:
    request = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(request, timeout=CASSETTE_TIMEOUT_SECONDS) as response:
            return response.status, response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as error:
        try:
            body = error.read().decode("utf-8", "replace")
        except Exception:
            body = ""
        return error.code, body


def _error_field(text: str, key: str) -> str:
    try:
        body = json.loads(text)
    except ValueError:
        return ""
    error = body.get("error") if isinstance(body, dict) else None
    value = error.get(key) if isinstance(error, dict) else None
    return value if isinstance(value, str) else ""


def fetch_cassette(
    server: tuple[str, str] | None, trace_id: str, fetch: CassetteFetch | None = None
) -> dict[str, Any]:
    """Downloads and checks a cassette; raises ReplaySetupError."""
    if server is None:
        raise ReplaySetupError(
            "no_server",
            "Replaying a source_trace_id needs the AgentTrace server: set api_key (or AGENTTRACE_API_KEY) and keep "
            "the SDK enabled, or pass a cassette instead.",
        )
    base_url, api_key = server
    url = f"{base_url}/v1/traces/{trace_id}/cassette"
    headers = {"Authorization": f"Bearer {api_key}", "Accept": "application/json", "User-Agent": USER_AGENT}
    try:
        status, text = (fetch or urllib_cassette_fetch)(url, headers)
    except Exception as error:
        raise ReplaySetupError("no_server", f"Could not reach the AgentTrace server at {base_url}: {error}") from None
    detail = _error_field(text, "message")
    suffix = f": {detail}" if detail else ""
    if status in (401, 403):
        raise ReplaySetupError("unauthorized", f"The server refused the API key (HTTP {status}){suffix}")
    if status == 404:
        raise ReplaySetupError(
            "cassette_not_found", f"The server has no trace {trace_id} in this key's project{suffix}"
        )
    if status == 409:
        code = _error_field(text, "code")
        raise ReplaySetupError(
            "not_replayable", f"Trace {trace_id} cannot be replayed{f' ({code})' if code else ''}{suffix}"
        )
    if status != 200:
        raise ReplaySetupError("no_server", f"The server answered HTTP {status} for the cassette{suffix}")
    try:
        body = json.loads(text)
    except ValueError:
        raise ReplaySetupError("invalid_cassette", "The server's cassette is not valid JSON") from None
    return validate_cassette(body)


def cassette_from_spans(spans: list[dict[str, Any]], exported_at: str) -> dict[str, Any]:
    """A cassette built from exported spans (what at.record captured), as the server would serve it."""
    ordered = sorted(spans, key=lambda span: span["sequence"])
    root = next((span for span in ordered if "parentSpanId" not in span), ordered[0])
    cassette_spans = []
    for span in ordered:
        entry: dict[str, Any] = {
            "spanId": span["spanId"],
            "parentSpanId": span.get("parentSpanId"),
            "name": span["name"],
            "kind": span["kind"],
            "sequence": span["sequence"],
            "startTime": span["startTime"],
            "endTime": span["endTime"],
            "status": span["status"],
        }
        for key in ("input", "output", "error"):
            if key in span:
                entry[key] = span[key]
        entry["attributes"] = span.get("attributes", {})
        entry["model"] = span.get("model")
        entry["provider"] = span.get("provider")
        entry["usage"] = {
            "inputTokens": span.get("inputTokens"),
            "outputTokens": span.get("outputTokens"),
            "costUsd": span.get("costUsd"),
        }
        cassette_spans.append(entry)
    start = min(span["startTime"] for span in ordered)
    end = max(span["endTime"] for span in ordered)
    return {
        "format": "agenttrace.cassette",
        "version": 1,
        "exportedAt": exported_at,
        "trace": {
            "traceId": root["traceId"],
            "name": root["name"],
            "status": root["status"],
            "startedAt": start,
            "endedAt": end,
            "durationMs": _duration_ms(start, end),
            "spanCount": len(ordered),
        },
        "spans": cassette_spans,
    }


def _duration_ms(start: str, end: str) -> int:
    from datetime import datetime

    try:
        parse = lambda text: datetime.fromisoformat(text.replace("Z", "+00:00"))  # noqa: E731
        return max(0, round((parse(end) - parse(start)).total_seconds() * 1000))
    except ValueError:
        return 0
