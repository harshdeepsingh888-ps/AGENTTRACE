"""Replays a recorded run of the OpenAI Agents SDK weather agent with its weather API fixed.

    python replay.py <trace_id> [span_id]

Every LLM call and tool call before the span is served from the recording (no network, $0); that span
and everything after it run live. Without a span ID it replays from the get_weather call that failed.
Prints the replay's steps and the web UI link comparing it with the recording.
"""

from __future__ import annotations

import asyncio
import json
import re
import sys
import urllib.error
import urllib.request
from typing import Any

from agents_weather import FakeOpenAI, create_fixed_weather_api, run_agent
from config import api_key, base_url, load_root_env, viewer_url

from reincarn8 import Reincarn8, ReplayResult, ReplaySetupError

TRACE_ID = re.compile(r"^[0-9a-f]{32}$")
SPAN_ID = re.compile(r"^[0-9a-f]{16}$")
USAGE = "Usage: python replay.py <trace_id> [span_id]"


def find_failed_weather_call(nodes: list[dict[str, Any]]) -> dict[str, Any] | None:
    """The first get_weather call that failed, in the order the spans started."""
    for node in nodes:
        if node["kind"] == "tool" and node["name"] == "get_weather" and node["status"] == "error":
            return node
        below = find_failed_weather_call(node.get("children", []))
        if below is not None:
            return below
    return None


def default_span_id(trace_id: str) -> str:
    request = urllib.request.Request(
        f"{base_url()}/v1/traces/{trace_id}?payloads=false",
        headers={"Authorization": f"Bearer {api_key()}"},
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            outline = json.loads(response.read())
    except urllib.error.HTTPError as error:
        if error.code == 404:
            raise SystemExit(f"Trace {trace_id} was not found in this key's project.") from None
        raise SystemExit(f"GET /v1/traces/{trace_id} answered {error.code}: {error.read()[:500]!r}") from None
    except urllib.error.URLError as error:
        raise SystemExit(f"Could not reach the Reincarn8 server at {base_url()}: {error.reason}") from None
    failed = find_failed_weather_call(outline["spans"])
    if failed is None:
        raise SystemExit(
            f"Trace {trace_id} has no failed get_weather call. Pass the span to replay from: {USAGE}"
        )
    return failed["spanId"]


def describe(step: Any) -> str:
    if step.mode == "cached":
        # Not 0 ms: serving builds the provider's response object, and the first one a process
        # builds pays the openai package's one-time model setup (pydantic builds its schema then).
        took = "" if step.duration_ms is None else f"{round(step.duration_ms)} ms, "
        return f"served from recording ({took}$0)"
    if step.mode == "live":
        return "ran live" if step.duration_ms is None else f"ran live ({round(step.duration_ms)} ms)"
    return "blocked: a tool not allowed to run live (live_tools)"


def print_steps(result: ReplayResult) -> None:
    depth: dict[str, int] = {}
    rows = []
    for step in result.steps:
        level = 0 if step.parent_span_id is None else depth.get(step.parent_span_id, 0) + 1
        depth[step.span_id] = level
        rows.append((f"{'  ' * level}{step.kind} {step.name}", step))
    width = max(len(label) for label, _ in rows)
    for label, step in rows:
        print(f"  {label.ljust(width)}  {describe(step)}")


def print_outcome(result: ReplayResult) -> None:
    if result.outcome.ok:
        print(f"\nAnswer: {result.outcome.value['answer']}")
    else:
        error = result.outcome.error
        print(f"\nThe agent raised: {type(error).__name__}: {error}")

    # Before the replay point, or at it: the recording no longer stands in for the run.
    # After it: the live part went another way, as expected.
    divergences = [d for d in result.divergences if d.region != "after"]
    changed_after = [d for d in result.divergences if d.region == "after"]
    if not divergences:
        print("\nNo divergences: up to the replay point, every call matched the recording.")
    else:
        print(f"\nDivergences ({len(divergences)}):")
        for divergence in divergences:
            print(f"  {divergence.kind} ({divergence.region}): {divergence.message}")
    if changed_after:
        print(f"\nChanged after the replay point ({len(changed_after)}):")
        for divergence in changed_after:
            print(f"  {divergence.kind}: {divergence.message}")
    if not result.inputs_verified:
        print("\nSome inputs were matched by name only (content capture off, or too large to hash).")


def main(argv: list[str]) -> int:
    if not argv or not TRACE_ID.match(argv[0]) or (len(argv) > 1 and not SPAN_ID.match(argv[1])):
        print(USAGE, file=sys.stderr)
        print("  trace_id: 32 lowercase hex characters, as main.py prints it", file=sys.stderr)
        print("  span_id:  16 lowercase hex characters; default: the get_weather call that failed", file=sys.stderr)
        return 1
    load_root_env()
    if not api_key():
        print("REINCARN8_API_KEY is not set: use the key you recorded with.", file=sys.stderr)
        return 1
    trace_id = argv[0]

    r8 = Reincarn8()  # reads REINCARN8_API_KEY and REINCARN8_BASE_URL
    try:
        from_span_id = argv[1] if len(argv) > 1 else default_span_id(trace_id)
        print(f"Replaying trace {trace_id} from span {from_span_id}, with the weather API fixed.\n")
        result = asyncio.run(r8.areplay(
            lambda: run_agent(r8, FakeOpenAI().client(), weather_api=create_fixed_weather_api()),
            source_trace_id=trace_id,
            from_span_id=from_span_id,
        ))
        # Send the replay's spans before saying where to see them.
        r8.flush(10)

        print_steps(result)
        print_outcome(result)
        stats = r8.stats()
        sent = f"{stats.exported_spans} spans sent, {stats.dropped_spans} dropped"
        print(f"\nReplay trace ID: {result.trace_id} ({sent})")
        print("Compare it with the recording in the web UI:")
        print(f"  {viewer_url()}/diff?base={trace_id}&head={result.trace_id}")
        return 0 if result.outcome.ok else 1
    except ReplaySetupError as error:
        print(f"Cannot replay ({error.code}): {error}", file=sys.stderr)
        return 1
    finally:
        r8.shutdown(10)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
