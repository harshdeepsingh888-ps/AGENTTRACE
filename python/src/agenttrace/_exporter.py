"""Sends ended spans to POST /v1/spans from a background thread.

A port of packages/sdk/src/exporter.ts: a bounded queue, flushed when a
batch fills or after flush_interval, one request at a time; gzip above
16 KiB; retries with backoff that honours Retry-After; a 401 stops all
sending; a 413 splits the batch. Nothing here raises into the caller.
"""

from __future__ import annotations

import email.utils
import gzip
import random as _random
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from ._json import dumps
from ._report import Report
from ._version import USER_AGENT

GZIP_THRESHOLD_BYTES = 16 * 1024
REQUEST_TIMEOUT_SECONDS = 10.0
MAX_ATTEMPTS = 3
BASE_RETRY_DELAY_SECONDS = 1.0
MAX_RETRY_DELAY_SECONDS = 30.0

_BODY_PREFIX = '{"spans":['
_BODY_SUFFIX = "]}"
_EMPTY_BODY_BYTES = len(_BODY_PREFIX) + len(_BODY_SUFFIX)


@dataclass(frozen=True)
class Response:
    status: int
    headers: Mapping[str, str]
    body: str


#: (url, headers, body) -> Response. Raises on a network failure.
Transport = Callable[[str, dict[str, str], bytes], Response]


@dataclass(frozen=True)
class Stats:
    #: Spans waiting to be sent.
    queued_spans: int
    #: Spans the server accepted.
    exported_spans: int
    #: Spans given up on: queue full, rejected by the server, or retries exhausted.
    dropped_spans: int


def urllib_transport(url: str, headers: dict[str, str], body: bytes) -> Response:
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT_SECONDS) as response:
            text = response.read().decode("utf-8", "replace")
            return Response(response.status, {k.lower(): v for k, v in response.headers.items()}, text)
    except urllib.error.HTTPError as error:
        try:
            text = error.read().decode("utf-8", "replace")
        except Exception:
            text = ""
        headers = {k.lower(): v for k, v in (error.headers or {}).items()}
        return Response(error.code, headers, text)


def parse_retry_after(value: str | None, now: float) -> float | None:
    """Seconds to wait from a Retry-After header, at most 30, or None."""
    if value is None:
        return None
    text = value.strip()
    if text.isdigit():
        return min(float(text), MAX_RETRY_DELAY_SECONDS)
    try:
        moment = email.utils.parsedate_to_datetime(text)
    except (TypeError, ValueError):
        return None
    if moment is None:
        return None
    return min(max(0.0, moment.timestamp() - now), MAX_RETRY_DELAY_SECONDS)


@dataclass(frozen=True)
class ExporterConfig:
    endpoint: str
    api_key: str
    max_queue_size: int
    max_batch_size: int
    max_batch_bytes: int
    flush_interval: float


class _Queued:
    __slots__ = ("bytes", "json")

    def __init__(self, json: str) -> None:
        self.json = json
        self.bytes = len(json.encode("utf-8"))


class Exporter:
    def __init__(
        self,
        config: ExporterConfig,
        report: Report,
        transport: Transport | None = None,
        sleep: Callable[[float], None] = time.sleep,
        jitter: Callable[[], float] = _random.random,
    ) -> None:
        self._config = config
        self._report = report
        self._transport = transport or urllib_transport
        self._sleep = sleep
        self._jitter = jitter
        self._queue: deque[_Queued] = deque()
        self._cond = threading.Condition()
        self._exported = 0
        self._dropped = 0
        #: Spans that entered the queue, and those that left it (sent or dropped).
        self._accepted = 0
        self._settled = 0
        self._busy = False
        self._flush_wanted = False
        self._due: float | None = None
        self._unauthorized = False
        self._closing = False
        self._closed = False
        self._thread: threading.Thread | None = None

    # -- the caller's side -------------------------------------------------

    def enqueue(self, span: dict[str, Any]) -> None:
        try:
            json = dumps(span)
        except Exception as error:
            with self._cond:
                self._dropped += 1
            self._report("internal", "Could not encode a span", error)
            return
        with self._cond:
            if self._unauthorized or self._closed:
                self._dropped += 1
                return
            if len(self._queue) >= self._config.max_queue_size:
                self._dropped += 1
                full = True
            else:
                full = False
                self._queue.append(_Queued(json))
                self._accepted += 1
                if self._due is None:
                    self._due = time.monotonic() + self._config.flush_interval
                self._ensure_thread()
                self._cond.notify_all()
        if full:
            self._report(
                "queue_full",
                f"The span queue is full ({self._config.max_queue_size} spans): new spans are dropped "
                "until it drains. stats().dropped_spans counts them",
            )

    def flush(self, timeout: float | None = None) -> bool:
        """Sends every span queued so far; True once they are all sent or dropped."""
        try:
            with self._cond:
                target = self._accepted
                if self._settled >= target:
                    return True
                self._flush_wanted = True
                self._ensure_thread()
                self._cond.notify_all()
                return self._cond.wait_for(
                    lambda: self._settled >= target or self._unauthorized, timeout
                )
        except Exception as error:
            self._report("internal", "Unexpected error while flushing spans", error)
            return False

    def shutdown(self, timeout: float | None = None) -> bool:
        """Flushes, then stops: later spans are dropped."""
        with self._cond:
            self._closing = True
        done = self.flush(timeout)
        with self._cond:
            self._closed = True
            self._cond.notify_all()
        return done

    def stats(self) -> Stats:
        with self._cond:
            return Stats(len(self._queue), self._exported, self._dropped)

    # -- the background thread ----------------------------------------------

    def _ensure_thread(self) -> None:
        if self._thread is None or not self._thread.is_alive():
            self._thread = threading.Thread(target=self._run, name="agenttrace-exporter", daemon=True)
            self._thread.start()

    def _ready(self) -> bool:
        if not self._queue or self._unauthorized:
            return False
        return (
            self._flush_wanted
            or self._closing
            or len(self._queue) >= self._config.max_batch_size
            or (self._due is not None and time.monotonic() >= self._due)
        )

    def _run(self) -> None:
        while True:
            with self._cond:
                while not self._ready():
                    if self._closed and not self._queue:
                        return
                    wait = None
                    if self._queue and self._due is not None:
                        wait = max(0.0, self._due - time.monotonic())
                    self._cond.wait(wait)
                remaining = len(self._queue)
                self._flush_wanted = False
                self._busy = True
            try:
                self._drain(remaining)
            except Exception as error:
                self._report("internal", "Unexpected error while sending spans", error)
            finally:
                with self._cond:
                    self._busy = False
                    self._due = (
                        time.monotonic() + self._config.flush_interval if self._queue else None
                    )
                    self._cond.notify_all()

    def _take_batch(self, max_count: int) -> list[_Queued]:
        with self._cond:
            size = _EMPTY_BODY_BYTES
            batch: list[_Queued] = []
            while len(batch) < max_count and self._queue:
                added = self._queue[0].bytes + (1 if batch else 0)
                if batch and size + added > self._config.max_batch_bytes:
                    break
                size += added
                batch.append(self._queue.popleft())
            return batch

    def _drain(self, remaining: int) -> None:
        while remaining > 0 and not self._unauthorized:
            batch = self._take_batch(min(remaining, self._config.max_batch_size))
            if not batch:
                return
            remaining -= len(batch)
            self._export(batch)

    def _settle(self, exported: int = 0, dropped: int = 0) -> None:
        with self._cond:
            self._exported += exported
            self._dropped += dropped
            self._settled += exported + dropped
            self._cond.notify_all()

    def _export(self, batch: list[_Queued]) -> None:
        if self._unauthorized:
            self._settle(dropped=len(batch))
            return
        kind, detail = self._send(batch)
        if kind == "ok":
            self._settle(exported=len(batch))
        elif kind == "too_large":
            if len(batch) > 1:
                middle = (len(batch) + 1) // 2
                self._export(batch[:middle])
                self._export(batch[middle:])
                return
            self._settle(dropped=1)
            self._report(
                "span_too_large",
                "The server rejected a span as too large (413) and it was dropped; "
                "lower max_payload_bytes (now limiting each input, output and attributes)",
            )
        elif kind == "unauthorized":
            with self._cond:
                self._unauthorized = True
                lost = len(self._queue)
                self._queue.clear()
            self._settle(dropped=len(batch) + lost)
            self._report(
                "unauthorized",
                "The server rejected the API key (401). AgentTrace stops sending spans; "
                "check AGENTTRACE_API_KEY",
            )
        elif kind == "rejected":
            self._settle(dropped=len(batch))
            self._report(
                "export_rejected",
                f"The server rejected a batch of {len(batch)} span(s) with {detail}; they were dropped",
            )
        else:
            self._settle(dropped=len(batch))
            self._report(
                "export_failed",
                f"Could not send {len(batch)} span(s) to {self._config.endpoint} after "
                f"{MAX_ATTEMPTS} attempts ({detail}); they were dropped",
            )

    def _backoff(self, attempt: int) -> float:
        exponential = BASE_RETRY_DELAY_SECONDS * 2 ** (attempt - 1)
        return min(MAX_RETRY_DELAY_SECONDS, exponential / 2 + self._jitter() * (exponential / 2))

    def _send(self, batch: list[_Queued]) -> tuple[str, str]:
        text = _BODY_PREFIX + ",".join(span.json for span in batch) + _BODY_SUFFIX
        body = text.encode("utf-8")
        headers = {
            "Authorization": f"Bearer {self._config.api_key}",
            "Content-Type": "application/json",
            "User-Agent": USER_AGENT,
        }
        if len(body) > GZIP_THRESHOLD_BYTES:
            body = gzip.compress(body)
            headers["Content-Encoding"] = "gzip"
        attempt = 1
        while True:
            retry_after: float | None = None
            try:
                response = self._transport(self._config.endpoint, headers, body)
                status = response.status
                if 200 <= status < 300:
                    return "ok", ""
                if status == 401:
                    return "unauthorized", ""
                if status == 413:
                    return "too_large", ""
                if status not in (408, 429) and status < 500:
                    return "rejected", f"HTTP {status}: {response.body[:2000]}"
                header = next((v for k, v in response.headers.items() if k.lower() == "retry-after"), None)
                retry_after = parse_retry_after(header, time.time())
                problem = f"HTTP {status}"
            except Exception as error:
                problem = (
                    f"no response within {REQUEST_TIMEOUT_SECONDS:g} s"
                    if isinstance(error, TimeoutError)
                    else f"{type(error).__name__}: {error}"
                )
            if attempt >= MAX_ATTEMPTS:
                return "failed", problem
            self._sleep(retry_after if retry_after is not None else self._backoff(attempt))
            attempt += 1
