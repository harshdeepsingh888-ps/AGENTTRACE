from __future__ import annotations

import gzip

from agenttrace import Response
from agenttrace._exporter import Exporter, ExporterConfig, parse_retry_after
from helpers import FakeTransport, make_trace


def config(**overrides) -> ExporterConfig:
    values = dict(
        endpoint="http://x/v1/spans", api_key="k", max_queue_size=100, max_batch_size=10,
        max_batch_bytes=4 * 1024 * 1024, flush_interval=3600.0,
    )
    values.update(overrides)
    return ExporterConfig(**values)


def span(name: str, size: int = 10) -> dict:
    return {"name": name, "pad": "x" * size}


def test_headers_and_gzip_above_16_kib() -> None:
    transport = FakeTransport()
    exporter = Exporter(config(), lambda *a: None, transport)
    exporter.enqueue(span("small"))
    assert exporter.flush(5)
    exporter.enqueue(span("big", 20_000))
    assert exporter.flush(5)
    first, second = transport.requests
    assert first["headers"]["Authorization"] == "Bearer k"
    assert first["headers"]["User-Agent"] == "agenttrace-sdk-python/0.1.0"
    assert "Content-Encoding" not in first["headers"]
    assert first["text"] == '{"spans":[{"name":"small","pad":"xxxxxxxxxx"}]}'
    assert second["headers"]["Content-Encoding"] == "gzip"
    assert gzip.decompress(second["body"]).startswith(b'{"spans":[{"name":"big"')


def test_batches_by_count_and_bytes() -> None:
    transport = FakeTransport()
    exporter = Exporter(config(max_batch_size=3, max_batch_bytes=1024), lambda *a: None, transport)
    for index in range(7):
        exporter.enqueue(span(str(index), 400))
    assert exporter.flush(5)
    assert [len(r["text"]) < 1024 + 500 for r in transport.requests]
    assert sum(r["text"].count('"name"') for r in transport.requests) == 7
    assert exporter.stats().exported_spans == 7


def test_retries_honour_retry_after_then_succeed() -> None:
    sleeps = []
    transport = FakeTransport(
        lambda n: Response(429, {"Retry-After": "7"}, "") if n == 1 else Response(503, {}, "")
        if n == 2 else Response(200, {}, "")
    )
    exporter = Exporter(config(), lambda *a: None, transport, sleep=sleeps.append, jitter=lambda: 0.0)
    exporter.enqueue(span("a"))
    assert exporter.flush(5)
    assert sleeps == [7.0, 1.0]
    assert exporter.stats().exported_spans == 1


def test_gives_up_after_three_attempts() -> None:
    problems = []
    transport = FakeTransport(lambda n: Response(500, {}, ""))
    exporter = Exporter(config(), lambda t, m, e=None: problems.append(t), transport, sleep=lambda s: None)
    exporter.enqueue(span("a"))
    assert exporter.flush(5)
    assert len(transport.requests) == 3
    assert problems == ["export_failed"]
    assert exporter.stats().dropped_spans == 1


def test_network_errors_are_retried() -> None:
    calls = []

    def transport(url, headers, body):
        calls.append(1)
        if len(calls) < 3:
            raise ConnectionError("refused")
        return Response(200, {}, "")

    exporter = Exporter(config(), lambda *a: None, transport, sleep=lambda s: None)
    exporter.enqueue(span("a"))
    assert exporter.flush(5)
    assert exporter.stats().exported_spans == 1


def test_401_stops_all_sending() -> None:
    problems = []
    transport = FakeTransport(lambda n: Response(401, {}, ""))
    exporter = Exporter(config(), lambda t, m, e=None: problems.append(t), transport)
    exporter.enqueue(span("a"))
    exporter.enqueue(span("b"))
    assert exporter.flush(5)
    exporter.enqueue(span("c"))
    assert exporter.flush(5)
    assert len(transport.requests) == 1
    assert problems == ["unauthorized"]
    assert exporter.stats().dropped_spans == 3


def test_413_splits_the_batch_until_one_span_is_dropped() -> None:
    problems = []

    def respond(n: int) -> Response:
        return Response(200, {}, "")

    sent = []

    def transport(url, headers, body):
        text = body.decode()
        sent.append(text.count('"name"'))
        return Response(413, {}, "") if "huge" in text else Response(200, {}, "")

    exporter = Exporter(config(), lambda t, m, e=None: problems.append(t), transport)
    for name in ("a", "b", "huge", "d"):
        exporter.enqueue(span(name))
    assert exporter.flush(5)
    assert sent[0] == 4
    assert exporter.stats().exported_spans == 3 and exporter.stats().dropped_spans == 1
    assert problems == ["span_too_large"]


def test_rejected_batches_are_dropped() -> None:
    problems = []
    exporter = Exporter(
        config(), lambda t, m, e=None: problems.append(m), FakeTransport(lambda n: Response(400, {}, "bad"))
    )
    exporter.enqueue(span("a"))
    assert exporter.flush(5)
    assert "HTTP 400: bad" in problems[0]


def test_queue_full_drops_the_oldest_spans_and_reports_once_per_episode() -> None:
    problems = []
    transport = FakeTransport()
    exporter = Exporter(config(max_queue_size=2), lambda t, m, e=None: problems.append((t, m)), transport)
    start_thread = exporter._ensure_thread
    exporter._ensure_thread = lambda: None  # keep spans queued
    for name in "abcd":
        exporter.enqueue(span(name))
    assert exporter.stats().queued_spans == 2 and exporter.stats().dropped_spans == 2
    assert [t for t, _m in problems] == ["queue_full"]
    assert "oldest" in problems[0][1]
    # The dropped spans count as settled, so flush() still returns.
    exporter._ensure_thread = start_thread
    assert exporter.flush(5)
    assert [s["name"] for s in transport.spans] == ["c", "d"]
    # The queue emptied: the next overflow is a new episode, reported again.
    exporter._ensure_thread = lambda: None
    for name in "efg":
        exporter.enqueue(span(name))
    assert [t for t, _m in problems] == ["queue_full", "queue_full"]


def test_at_exit_each_batch_is_tried_once_and_the_rest_dropped() -> None:
    problems = []
    attempts = []

    def refuse(url, headers, body):
        attempts.append(body)
        raise ConnectionRefusedError("refused")

    exporter = Exporter(
        config(max_batch_size=10), lambda t, m, e=None: problems.append((t, m)), refuse,
        sleep=lambda _s: (_ for _ in ()).throw(AssertionError("no retry wait at exit")),
    )
    exporter._ensure_thread = lambda: None
    for index in range(35):
        exporter.enqueue(span(str(index)))
    exporter._ensure_thread = Exporter._ensure_thread.__get__(exporter)
    assert exporter.shutdown(5, exiting=True)
    assert len(attempts) == 1
    assert exporter.stats().dropped_spans == 35 and exporter.stats().queued_spans == 0
    assert [t for t, _m in problems] == ["export_failed"]
    assert "as the process exited" in problems[0][1] and "35 span(s)" in problems[0][1]


def test_the_exit_hook_ends_a_retry_wait_early() -> None:
    import threading
    import time

    attempts = []
    waiting = threading.Event()

    def refuse(url, headers, body):
        attempts.append(time.monotonic())
        if len(attempts) == 1:
            waiting.set()
        raise ConnectionRefusedError("refused")

    exporter = Exporter(config(), lambda *a: None, refuse, jitter=lambda: 1.0)
    exporter.enqueue(span("a"))
    exporter.flush(0)
    assert waiting.wait(5)
    started = time.monotonic()
    assert exporter.shutdown(5, exiting=True)
    # Without the wake-up this waited out a 1 s backoff, then a 2 s one.
    assert time.monotonic() - started < 0.5
    assert len(attempts) == 2
    assert exporter.stats().dropped_spans == 1


def test_a_plain_shutdown_still_retries() -> None:
    sleeps = []
    transport = FakeTransport(lambda n: Response(503, {}, "") if n < 3 else Response(200, {}, ""))
    exporter = Exporter(config(), lambda *a: None, transport, sleep=sleeps.append, jitter=lambda: 0.0)
    exporter.enqueue(span("a"))
    assert exporter.shutdown(5)
    assert len(sleeps) == 2 and exporter.stats().exported_spans == 1


def test_flush_interval_sends_without_flush() -> None:
    transport = FakeTransport()
    exporter = Exporter(config(flush_interval=0.05), lambda *a: None, transport)
    exporter.enqueue(span("a"))
    import time

    deadline = time.monotonic() + 5
    while not transport.requests and time.monotonic() < deadline:
        time.sleep(0.01)
    assert transport.requests


def test_parse_retry_after() -> None:
    assert parse_retry_after("3", 0) == 3.0
    assert parse_retry_after("120", 0) == 30.0
    assert parse_retry_after("Wed, 21 Oct 2015 07:28:00 GMT", 1445412470.0) == 10.0
    assert parse_retry_after("soon", 0) is None
    assert parse_retry_after(None, 0) is None


def test_spans_after_shutdown_are_dropped() -> None:
    at, _transport = make_trace()
    at.shutdown(5)
    exporter = at.tracer.exporter
    exporter.enqueue(span("late"))
    assert exporter.stats().dropped_spans == 1
