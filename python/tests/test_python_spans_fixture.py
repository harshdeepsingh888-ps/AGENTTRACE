"""Spans the Python SDK sends, for the server's contract test.

fixtures/contract/python-spans.json holds spans built from hostile values;
packages/server/test/sdk-contract.test.ts checks that they pass the server's
validation. Ids and clocks are fixed, so the file only changes when the SDK
does: set AGENTTRACE_UPDATE_FIXTURES=1 to rewrite it.
"""

from __future__ import annotations

import datetime as dt
import itertools
import json
import os
from pathlib import Path
from typing import Any

from helpers import counter_random, make_trace

FIXTURE = Path(__file__).resolve().parents[2] / "fixtures" / "contract" / "python-spans.json"
NASTY = "nul\x00 high\ud800 low\udc00 pair\U0001f600 end"
LONG_NAME = "n" * 2000 + NASTY


def hostile() -> dict[str, Any]:
    value: dict[str, Any] = {
        "big": 10**30,
        "huge_int": 10**400,
        "text": NASTY,
        "huge": "x" * 10_000,
        "key\x00nul": 1,
        "key\ud800lone": 2,
        "nested": {"deeper": {"text": NASTY, "nan": float("nan"), "inf": float("-inf")}},
        "when": dt.datetime(2026, 1, 2, 3, 4, 5, 678000, tzinfo=dt.timezone.utc),
        "bytes": b"\x00" * 1024,
        "fn": lambda: 1,
        "tuple": (1, 2.5, None),
        "set": {NASTY},
        5: "int key",
    }
    value["self"] = value
    deep: list[Any] = []
    cursor = deep
    for _ in range(100):
        cursor.append([])
        cursor = cursor[0]
    value["deep"] = deep
    return value


def build_spans() -> list[dict[str, Any]]:
    wall = itertools.count(1_767_225_600_000, 7)
    mono = itertools.count(0, 3)
    at, transport = make_trace(
        max_payload_bytes=2048,
        _deps={"random": counter_random(), "clock": lambda: next(wall), "monotonic": lambda: next(mono)},
    )

    @at.wrap(name=LONG_NAME, kind="tool")
    def tool(*_args: Any) -> Any:
        return hostile()

    @at.span(kind="retrieval")
    def fails() -> None:
        raise RuntimeError("x" * 40_000 + NASTY)

    with at.trace(LONG_NAME, input=hostile(), attributes={"a": hostile(), NASTY: NASTY}) as root:
        tool(hostile(), NASTY)
        try:
            fails()
        except RuntimeError:
            pass
        with at.span("usage", kind="llm") as llm:
            llm.set_model(LONG_NAME, NASTY)
            llm.set_usage(input_tokens=1e15, output_tokens=-5, cost_usd=1e12)
            llm.set_output({"text": NASTY})
        with at.span("empty", input=None):
            pass
        root.set_attributes({"late": [NASTY, 1.0, -0.0]})
    assert at.flush(10)
    spans = transport.spans + large_spans()
    for span in spans:
        # The traceback names files on this machine.
        if "error" in span:
            span["error"]["stack"] = "<stack>"
    return spans


def deep_list(levels: int) -> list[Any]:
    root: list[Any] = []
    cursor = root
    for _ in range(levels):
        child: list[Any] = []
        cursor.append(child)
        cursor = child
    return root


def large_spans() -> list[dict[str, Any]]:
    """Spans past the server's limits unless the SDK cuts them: 300 attributes (the server
    takes 256) and a 100,000-deep input (it takes 128 levels; the SDK keeps 64).

    Their own AgentTrace, so max_payload_bytes leaves them whole, and ids that follow
    the first trace's.
    """
    ids = itertools.count(1000)
    wall = itertools.count(1_767_225_700_000, 7)
    mono = itertools.count(0, 3)
    at, transport = make_trace(
        _deps={
            "random": lambda size: next(ids).to_bytes(size, "big"),
            "clock": lambda: next(wall),
            "monotonic": lambda: next(mono),
        },
    )
    many = {f"user.{index}": index for index in range(300)}
    with at.trace("many attributes", attributes=many) as root:
        root.set_attributes({"user.late": True})
        with at.span("deep", kind="tool", input=deep_list(100_000)):
            pass
    assert at.flush(10)
    return transport.spans


def test_python_spans_fixture_is_up_to_date() -> None:
    spans = build_spans()
    assert len(spans) == 7
    many = next(span for span in spans if span["name"] == "many attributes")["attributes"]
    assert many["agenttrace.dropped_attributes"] == 77 and len(many) == 225
    text = json.dumps({"spans": spans}, indent=2, ensure_ascii=True) + "\n"
    if os.environ.get("AGENTTRACE_UPDATE_FIXTURES") == "1":
        FIXTURE.write_text(text, encoding="utf-8", newline="\n")
    committed = FIXTURE.read_text(encoding="utf-8").replace("\r\n", "\n")
    assert committed == text, "python-spans.json is stale: rerun with AGENTTRACE_UPDATE_FIXTURES=1"
