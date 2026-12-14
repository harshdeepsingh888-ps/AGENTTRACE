"""A process that ends with the server down: bounded memory, the same result, a prompt exit."""

from __future__ import annotations

import socket
import subprocess
import sys
import time

CHILD = """
import sys, time
from agenttrace import AgentTrace

at = AgentTrace(api_key="at_test", base_url=sys.argv[1], max_queue_size=1000, max_batch_size=100)
max_queued = 0

def step(index):
    return index

@at.wrap(name="agent")
def agent():
    global max_queued
    total = 0
    for index in range(30_000):
        with at.span(f"step {index}", kind="tool"):
            total += step(index)
        max_queued = max(max_queued, at.stats().queued_spans)
    return total

print("result", agent())
stats = at.stats()
print("max_queued", max_queued)
print("accounted", stats.queued_spans + stats.exported_spans + stats.dropped_spans)
print("work_done", time.time(), flush=True)
"""

# Connecting to a refused port takes about 2 s on Windows, which retries the
# connection; elsewhere it fails at once. One attempt at exit, then the queue
# is dropped: without that, each queued batch got its retries, for up to 5 s.
EXIT_BOUND_SECONDS = 4.0 if sys.platform == "win32" else 1.5


def dead_port() -> int:
    """A port that was free a moment ago: connections to it are refused."""
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def test_30000_spans_with_the_server_down_keep_memory_bounded_and_exit_promptly() -> None:
    child = subprocess.run(
        [sys.executable, "-c", CHILD, f"http://127.0.0.1:{dead_port()}"],
        capture_output=True,
        text=True,
        timeout=120,
    )
    exited = time.time()
    assert child.returncode == 0, child.stderr
    lines = dict(line.split(" ", 1) for line in child.stdout.splitlines())
    assert lines["result"] == str(sum(range(30_000)))
    # Drop-oldest keeps the queue at its bound however many spans end.
    assert int(lines["max_queued"]) <= 1000
    assert int(lines["accounted"]) <= 30_001
    elapsed = exited - float(lines["work_done"])
    assert elapsed < EXIT_BOUND_SECONDS, f"the process took {elapsed:.2f} s to exit after its work"
    warnings = [line for line in child.stderr.splitlines() if "[agenttrace]" in line]
    # The default logger reports each problem type once.
    assert len(warnings) == len(set(w.split("]", 1)[1][:40] for w in warnings)), child.stderr
    assert "Traceback" not in child.stderr, child.stderr
