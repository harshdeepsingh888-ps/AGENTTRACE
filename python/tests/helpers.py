"""Test doubles: a transport that captures what the SDK sends, and a fixed clock."""

from __future__ import annotations

import gzip
import itertools
import json
from collections.abc import Callable
from typing import Any

from agenttrace import AgentTrace, Problem, Response


class FakeTransport:
    def __init__(self, respond: Callable[[int], Response] | None = None) -> None:
        self.requests: list[dict[str, Any]] = []
        self._respond = respond or (lambda _n: Response(202, {}, '{"accepted":1}'))

    def __call__(self, url: str, headers: dict[str, str], body: bytes) -> Response:
        raw = gzip.decompress(body) if headers.get("Content-Encoding") == "gzip" else body
        text = raw.decode("utf-8")
        self.requests.append({"url": url, "headers": dict(headers), "body": body, "text": text})
        return self._respond(len(self.requests))

    @property
    def spans(self) -> list[dict[str, Any]]:
        return [span for request in self.requests for span in json.loads(request["text"])["spans"]]


def counter_random() -> Callable[[int], bytes]:
    counter = itertools.count(1)
    return lambda size: next(counter).to_bytes(size, "big")


def make_trace(
    transport: FakeTransport | None = None, problems: list[Problem] | None = None, **options: Any
) -> tuple[AgentTrace, FakeTransport]:
    transport = transport or FakeTransport()
    deps = options.pop("_deps", {})
    deps.setdefault("sleep", lambda _s: None)
    at = AgentTrace(
        api_key="at_test",
        base_url="http://agenttrace.test",
        transport=transport,
        flush_interval=3600,
        logger=(problems.append if problems is not None else (lambda _p: None)),
        _deps=deps,
        **options,
    )
    return at, transport


def spans_by_name(transport: FakeTransport) -> dict[str, dict[str, Any]]:
    return {span["name"]: span for span in transport.spans}
