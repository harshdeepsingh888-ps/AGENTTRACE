"""Deeply nested values: cut at 64 levels (the server takes 128), never a RecursionError."""

from __future__ import annotations

import json
from typing import Any

import pytest

from agenttrace import AgentTrace
from agenttrace._serialize import MAX_DEPTH
from helpers import make_trace

DEEP = 100_000


def deep_list(levels: int) -> list[Any]:
    root: list[Any] = []
    cursor = root
    for _ in range(levels):
        child: list[Any] = []
        cursor.append(child)
        cursor = child
    return root


def deep_dict(levels: int) -> dict[str, Any]:
    root: dict[str, Any] = {}
    cursor = root
    for _ in range(levels):
        child: dict[str, Any] = {}
        cursor["k"] = child
        cursor = child
    return root


class Node:
    def __init__(self, child: Node | None = None) -> None:
        self.child = child


def deep_object(levels: int) -> Node:
    node = Node()
    for _ in range(levels):
        node = Node(node)
    return node


def json_depth(value: Any) -> int:
    """Levels of arrays and objects, counted without recursion."""
    deepest = 0
    stack = [(value, 1)]
    while stack:
        item, level = stack.pop()
        if isinstance(item, dict):
            deepest = max(deepest, level)
            stack.extend((child, level + 1) for child in item.values())
        elif isinstance(item, list):
            deepest = max(deepest, level)
            stack.extend((child, level + 1) for child in item)
    return deepest


def test_the_cut_is_at_64_levels() -> None:
    assert MAX_DEPTH == 64


@pytest.mark.parametrize("make", [deep_list, deep_dict, deep_object], ids=["list", "dict", "object"])
def test_a_100000_deep_value_is_recorded_cut_at_64_levels(make: Any) -> None:
    at, transport = make_trace()
    value = make(DEEP)

    @at.wrap(name="tool", kind="tool")
    def tool(argument: Any) -> Any:
        return argument

    with at.trace("agent", input=value, attributes={"deep": value}) as root:
        assert tool(value) is value
        root.set_output(value)
    assert at.flush(5)

    spans = transport.spans
    assert len(spans) == 2
    for span in spans:
        for field in ("input", "output", "attributes"):
            if field in span:
                assert 1 <= json_depth(span[field]) <= MAX_DEPTH, (span["name"], field)
        assert "[Too deep]" in json.dumps(span)


def test_a_100000_deep_value_records_and_replays() -> None:
    at = AgentTrace(enabled=False, logger=lambda _problem: None)
    calls: list[int] = []

    @at.wrap(name="lookup", kind="tool")
    def lookup(question: Any) -> Any:
        calls.append(1)
        return deep_list(DEEP)

    @at.wrap(name="agent")
    def agent() -> int:
        return json_depth(lookup(deep_dict(DEEP)))

    recorded = at.record(agent)
    assert recorded.outcome.unwrap() == DEEP + 1
    cassette = json.loads(json.dumps(recorded.cassette))
    assert [span["name"] for span in cassette["spans"]] == ["agent", "lookup"]
    replayed = at.replay(agent, cassette=cassette)
    assert replayed.divergences == [], replayed.divergences
    assert replayed.calls["cached"] == 1, replayed.calls
    assert calls == [1], "the replay ran the tool instead of serving it from the cassette"
    # The replay serves the output as recorded: cut at 64 levels.
    assert replayed.outcome.unwrap() <= MAX_DEPTH
