"""A process that ends with the server down: bounded memory, the same result, a prompt exit."""

from __future__ import annotations

import socket
import subprocess
import sys
import threading
import time

CHILD = """
import sys, time
from reincarn8 import Reincarn8

r8 = Reincarn8(api_key="at_test", base_url=sys.argv[1], max_queue_size=1000, max_batch_size=100)
max_queued = 0

def step(index):
    return index

@r8.wrap(name="agent")
def agent():
    global max_queued
    total = 0
    for index in range(30_000):
        with r8.span(f"step {index}", kind="tool"):
            total += step(index)
        max_queued = max(max_queued, r8.stats().queued_spans)
    return total

print("result", agent())
stats = r8.stats()
print("max_queued", max_queued)
print("accounted", stats.queued_spans + stats.exported_spans + stats.dropped_spans)
print("work_done", time.time(), flush=True)
"""

# Only catches a process that hangs: connecting to a refused port alone takes about 2 s on
# Windows. test_at_exit_one_batch_is_tried_once_and_the_rest_dropped checks the behaviour.
EXIT_BOUND_SECONDS = 15.0 if sys.platform == "win32" else 5.0

# Ten batches are queued when it exits. Its exit hook, registered after the SDK's, runs just
# before it: it says so on stdout, and waits while the test counts connections.
EXIT_CHILD = """
import atexit, sys
from reincarn8 import Reincarn8

r8 = Reincarn8(api_key="at_test", base_url=sys.argv[1], max_queue_size=1000, max_batch_size=100)

@atexit.register
def about_to_exit():
    print("queued", r8.stats().queued_spans, flush=True)
    sys.stdin.readline()

for index in range(1100):
    with r8.span(f"step {index}", kind="tool"):
        pass
"""


def dead_port() -> int:
    """A port that was free a moment ago: connections to it are refused."""
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


class ClosingServer:
    """Accepts each connection and closes it at once: a connection-level failure, like a server
    that is down, but without the 2 s a refused connection takes on Windows."""

    def __init__(self) -> None:
        self._listener = socket.create_server(("127.0.0.1", 0), backlog=128)
        self.port: int = self._listener.getsockname()[1]
        self._accepted = 0
        self._own = 0
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self) -> None:
        while True:
            try:
                connection, _ = self._listener.accept()
            except OSError:
                return
            self._accepted += 1
            connection.close()

    def connections(self) -> int:
        """How many connections were made so far. Connections are accepted in order, so once one
        of our own has been closed, every earlier one has been counted."""
        self._own += 1
        with socket.create_connection(("127.0.0.1", self.port), timeout=30) as own:
            try:
                own.recv(1)
            except ConnectionError:
                pass
        return self._accepted - self._own

    def close(self) -> None:
        self._listener.close()


def test_at_exit_one_batch_is_tried_once_and_the_rest_dropped() -> None:
    server = ClosingServer()
    child = subprocess.Popen(
        [sys.executable, "-c", EXIT_CHILD, f"http://127.0.0.1:{server.port}"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        assert child.stdout is not None
        name, _, queued = child.stdout.readline().partition(" ")
        before = server.connections()
        _, stderr = child.communicate("\n", timeout=120)
        after = server.connections() - before
    finally:
        child.kill()
        server.close()
    assert child.returncode == 0, stderr
    assert name == "queued", stderr
    # Several batches were waiting, so trying each of them would show.
    assert int(queued) >= 900
    # _exporter.py: once _exiting is set, the batch in hand gets one last try, and when that
    # fails the rest of the queue is dropped untried: 1 connection. One more is possible when a
    # try starts after the count above but fails before _exiting is set. Trying each queued
    # batch once would make 9 or more; retrying them, as many as fit in the 5 s flush.
    assert after <= 2, f"{after} connections were made at exit"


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
    warnings = [line for line in child.stderr.splitlines() if "[reincarn8]" in line]
    # The default logger reports each problem type once.
    assert len(warnings) == len(set(w.split("]", 1)[1][:40] for w in warnings)), child.stderr
    assert "Traceback" not in child.stderr, child.stderr
