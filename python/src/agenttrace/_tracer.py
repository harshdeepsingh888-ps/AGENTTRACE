"""Spans, their context, and the AgentTrace entry point.

A port of packages/sdk/src/tracer.ts. The active span lives in a
contextvars.ContextVar, Python's counterpart of AsyncLocalStorage: it follows
await and asyncio tasks, and each thread starts with none.
"""

from __future__ import annotations

import atexit
import contextvars
import functools
import inspect
import itertools
import math
import os
import threading
import time
import weakref
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, TypeVar

from ._attributes import OUTPUT_SOURCE_ATTRIBUTE, TRUNCATED_FIELDS_ATTRIBUTE
from ._exporter import Exporter, ExporterConfig, Stats, Transport
from ._ids import INVALID_SPAN_ID, INVALID_TRACE_ID, RandomBytes, new_span_id, new_trace_id
from ._report import Logger, Report, create_report
from ._serialize import (
    MAX_INT4,
    MAX_LABEL_LENGTH,
    MAX_NAME_LENGTH,
    UNDEFINED,
    clamp_cost_usd,
    clamp_label,
    clamp_text,
    clamp_token_count,
    describe_error,
    safe_string,
    serialize_payload,
)

SPAN_KINDS = ("agent", "llm", "tool", "retrieval", "function")
DEFAULT_SPAN_NAME = "unnamed"
DEFAULT_BASE_URL = "http://localhost:4000"
DEFAULT_MAX_PAYLOAD_BYTES = 1024 * 1024
DEFAULT_MAX_QUEUE_SIZE = 10_000
DEFAULT_MAX_BATCH_SIZE = 200
MAX_BATCH_SIZE = 1000
DEFAULT_MAX_BATCH_BYTES = 4 * 1024 * 1024
DEFAULT_FLUSH_INTERVAL = 1.0
MIN_PAYLOAD_BYTES = 1024
#: How long the exit handler waits for queued spans to be sent.
EXIT_FLUSH_TIMEOUT = 5.0

F = TypeVar("F", bound=Callable[..., Any])


# -- configuration -----------------------------------------------------------


@dataclass
class Config:
    enabled: bool
    api_key: str
    endpoint: str
    capture_content: bool
    max_payload_bytes: int
    max_queue_size: int
    max_batch_size: int
    max_batch_bytes: int
    flush_interval: float


def _read_text(value: Any) -> str | None:
    return value.strip() if isinstance(value, str) and value.strip() else None


def _read_integer(value: Any, name: str, fallback: int, low: int, high: int, report: Report) -> int:
    if value is None:
        return fallback
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        report("invalid_option", f"{name} must be a finite number; using the default, {fallback}")
        return fallback
    clamped = min(high, max(low, math.floor(value)))
    if clamped != value:
        report("invalid_option", f"{name} must be an integer from {low} to {high}; using {clamped}")
    return clamped


def resolve_config(options: Mapping[str, Any], env: Mapping[str, str], report: Report) -> Config:
    """Options, then environment variables, then defaults. Never raises."""
    interval = options.get("flush_interval")
    if interval is not None and (
        isinstance(interval, bool) or not isinstance(interval, (int, float)) or not 0 <= interval < 1e7
    ):
        report("invalid_option", f"flush_interval must be seconds >= 0; using {DEFAULT_FLUSH_INTERVAL}")
        interval = None
    config = Config(
        enabled=options.get("enabled") is not False,
        api_key=_read_text(options.get("api_key")) or _read_text(env.get("AGENTTRACE_API_KEY")) or "",
        endpoint="",
        capture_content=options.get("capture_content") is not False,
        max_payload_bytes=_read_integer(
            options.get("max_payload_bytes"), "max_payload_bytes", DEFAULT_MAX_PAYLOAD_BYTES,
            MIN_PAYLOAD_BYTES, 2**53 - 1, report,
        ),
        max_queue_size=_read_integer(
            options.get("max_queue_size"), "max_queue_size", DEFAULT_MAX_QUEUE_SIZE, 1, 2**53 - 1, report
        ),
        max_batch_size=_read_integer(
            options.get("max_batch_size"), "max_batch_size", DEFAULT_MAX_BATCH_SIZE, 1, MAX_BATCH_SIZE, report
        ),
        max_batch_bytes=_read_integer(
            options.get("max_batch_bytes"), "max_batch_bytes", DEFAULT_MAX_BATCH_BYTES,
            MIN_PAYLOAD_BYTES, 2**53 - 1, report,
        ),
        flush_interval=DEFAULT_FLUSH_INTERVAL if interval is None else float(interval),
    )
    if not config.enabled:
        report("disabled", "AgentTrace is disabled (enabled=False): nothing is recorded")
        return config
    if not config.api_key:
        report(
            "disabled",
            "AgentTrace is disabled: no API key. Pass api_key or set AGENTTRACE_API_KEY. Nothing is recorded",
        )
        config.enabled = False
        return config
    base_url = (
        _read_text(options.get("base_url")) or _read_text(env.get("AGENTTRACE_BASE_URL")) or DEFAULT_BASE_URL
    )
    if not (base_url.startswith("http://") or base_url.startswith("https://")) or len(base_url) <= 8:
        report("disabled", f"AgentTrace is disabled: base_url {base_url!r} is not an http(s) URL")
        config.enabled = False
        return config
    config.endpoint = base_url.rstrip("/") + "/v1/spans"
    return config


# -- spans -------------------------------------------------------------------


@dataclass
class TraceState:
    trace_id: str
    wall_anchor_ms: float
    monotonic_anchor_ms: float
    sequence: itertools.count = field(default_factory=itertools.count)
    #: Set on the trace a replay runs as.
    replay: Any = None


@dataclass
class StartSpanRequest:
    name: Any
    kind: str
    #: A 1-tuple, so that an input of None can be told from none.
    input: tuple[Any] | None = None
    attributes: Any = None
    #: trace() always starts a new trace; span() only without an active span.
    new_trace: bool = False
    #: "cache" or "rerun", for replay.
    replay: str | None = None
    #: Whether the caller can serve a recorded result without running (decorators and LLM wrappers).
    can_serve: bool = False


@dataclass
class SpanContext:
    trace: TraceState
    span: RecordingSpan


class SpanHandle:
    """The span user code sees. No method raises; calls after the span ended are ignored."""

    __slots__ = ("_span",)

    def __init__(self, span: RecordingSpan | None) -> None:
        self._span = span

    @property
    def trace_id(self) -> str:
        """32 lowercase hex characters; all zeros when nothing is recorded."""
        return self._span.trace_id if self._span else INVALID_TRACE_ID

    @property
    def span_id(self) -> str:
        """16 lowercase hex characters; all zeros when nothing is recorded."""
        return self._span.span_id if self._span else INVALID_SPAN_ID

    def _guard(self, method: str, action: Callable[[RecordingSpan], None]) -> None:
        span = self._span
        if span is None:
            return
        if span.ended:
            span.tracer.report(
                "span_already_ended", f"span.{method}() was called after the span ended; the call was ignored"
            )
            return
        try:
            action(span)
        except Exception as error:
            span.tracer.report("internal", f"span.{method}() failed", error)

    def set_attributes(self, attributes: Mapping[str, Any]) -> None:
        """Merged into the span's attributes; later calls win per key."""
        self._guard("set_attributes", lambda span: _copy_entries(attributes, span.attributes))

    def set_model(self, model: str, provider: str | None = None) -> None:
        self._guard("set_model", lambda span: span.set_model(model, provider))

    def set_usage(
        self,
        input_tokens: int | None = None,
        output_tokens: int | None = None,
        cost_usd: float | None = None,
    ) -> None:
        """Merged into the recorded usage; later calls win per field."""
        self._guard(
            "set_usage",
            lambda span: span.set_usage(
                input_tokens=input_tokens, output_tokens=output_tokens, cost_usd=cost_usd
            ),
        )

    def set_output(self, output: Any) -> None:
        """Recorded as the output instead of the function's return value."""

        def action(span: RecordingSpan) -> None:
            span.set_output(output)
            span.output_set_by_user = True

        self._guard("set_output", action)


NOOP_SPAN_HANDLE = SpanHandle(None)


def _copy_entries(source: Any, target: dict[str, Any]) -> None:
    if not isinstance(source, Mapping):
        return
    for key in list(source.keys()):
        try:
            target[key] = source[key]
        except Exception:
            target[key] = UNDEFINED


def _iso(epoch_ms: float) -> str:
    moment = datetime.fromtimestamp(math.floor(epoch_ms) / 1000, tz=timezone.utc)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"


def span_name_text(name: Any) -> str:
    if name is None:
        return DEFAULT_SPAN_NAME
    text = name if isinstance(name, str) else safe_string(name)
    return clamp_text(text, MAX_NAME_LENGTH) if text else DEFAULT_SPAN_NAME


def clean_sdk_value(value: Any) -> Any:
    """A storable copy: strings sanitized and cut to MAX_LABEL_LENGTH, non-finite numbers null."""
    if isinstance(value, str):
        return clamp_text(value, MAX_LABEL_LENGTH)
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, (list, tuple)):
        return [clean_sdk_value(item) for item in value]
    if isinstance(value, Mapping):
        return {clamp_text(str(key), MAX_LABEL_LENGTH): clean_sdk_value(item) for key, item in value.items()}
    return value


class RecordingSpan:
    """One span between start and end. What user code hands over is serialized once, at the end."""

    def __init__(
        self, tracer: Tracer, request: StartSpanRequest, trace: TraceState, parent: RecordingSpan | None
    ) -> None:
        self.tracer = tracer
        self.trace_id = trace.trace_id
        self.span_id = new_span_id(tracer.random)
        self.parent_span_id = parent.span_id if parent else None
        self.exported = tracer.recording
        self.replay: Any = None
        self.name = request.name
        self.kind = request.kind
        self.sequence = min(next(trace.sequence), MAX_INT4)
        self.start_monotonic_ms = tracer.monotonic_ms()
        self.start_wall_ms = trace.wall_anchor_ms + (self.start_monotonic_ms - trace.monotonic_anchor_ms)
        self.input = request.input
        self.output: tuple[Any] | None = None
        self.attributes: dict[str, Any] = {}
        _copy_entries(request.attributes, self.attributes)
        self.sdk_attributes: dict[str, Any] = {}
        self.model: Any = None
        self.provider: Any = None
        self.usage: dict[str, Any] = {}
        self.ended = False
        self.output_set_by_user = False
        self.context = SpanContext(trace, self)
        self.handle = SpanHandle(self)

    def set_model(self, model: Any, provider: Any = None) -> None:
        if isinstance(model, str):
            self.model = model
        if isinstance(provider, str):
            self.provider = provider

    def set_usage(self, **usage: Any) -> None:
        for key in ("input_tokens", "output_tokens", "cost_usd"):
            if usage.get(key) is not None:
                self.usage[key] = usage[key]

    def set_output(self, output: Any) -> None:
        self.output = (output,)

    def set_sdk_attribute(self, key: str, value: Any) -> None:
        self.sdk_attributes[key] = clean_sdk_value(value)

    def set_raw_sdk_attribute(self, key: str, value: Any) -> None:
        """An SDK attribute kept whole (sanitized, not cut), within max_payload_bytes."""
        payload = serialize_payload(value, self.tracer.config.max_payload_bytes)
        if payload is not None and not payload.truncated:
            self.sdk_attributes[key] = payload.value

    def end(self, ok: bool, value: Any = None, error: BaseException | None = None) -> None:
        """Ends the span once; later calls do nothing. Never raises."""
        if self.ended:
            return
        self.ended = True
        try:
            duration_ms = max(0.0, self.tracer.monotonic_ms() - self.start_monotonic_ms)
            if self.replay is not None:
                self.replay.session.on_span_end(self.replay, "ok" if ok else "error", duration_ms)
            if self.exported and self.tracer.exporter is not None:
                self.tracer.exporter.enqueue(
                    self.to_exported_span(ok, value, error, self.start_wall_ms + duration_ms)
                )
        except Exception as problem:
            self.tracer.report("internal", "Could not record a span; it was dropped", problem)

    def to_exported_span(
        self, ok: bool, value: Any, error: BaseException | None, end_wall_ms: float
    ) -> dict[str, Any]:
        config = self.tracer.config
        span: dict[str, Any] = {
            "traceId": self.trace_id,
            "spanId": self.span_id,
            "name": span_name_text(self.name),
            "kind": self.kind,
            "status": "ok" if ok else "error",
            "startTime": _iso(self.start_wall_ms),
            "endTime": _iso(end_wall_ms),
            "sequence": self.sequence,
        }
        if self.parent_span_id is not None:
            span["parentSpanId"] = self.parent_span_id
        truncated: list[str] = []
        if config.capture_content:
            output = self.output if self.output is not None else ((value,) if ok else None)
            for name, recorded in (("input", self.input), ("output", output)):
                if recorded is None:
                    continue
                payload = serialize_payload(recorded[0], config.max_payload_bytes)
                if payload is not None:
                    span[name] = payload.value
                    if payload.truncated:
                        truncated.append(name)
        if not ok:
            span["error"] = (
                describe_error(error) if error is not None else {"message": "unknown error"}
            )
        model = clamp_label(self.model)
        if model is not None:
            span["model"] = model
        provider = clamp_label(self.provider)
        if provider is not None:
            span["provider"] = provider
        for key, wire, clamp in (
            ("input_tokens", "inputTokens", clamp_token_count),
            ("output_tokens", "outputTokens", clamp_token_count),
            ("cost_usd", "costUsd", clamp_cost_usd),
        ):
            clamped = clamp(self.usage.get(key))
            if clamped is not None:
                span[wire] = clamped
        attributes: dict[str, Any] = {}
        if self.attributes:
            payload = serialize_payload(self.attributes, config.max_payload_bytes)
            if payload is not None and isinstance(payload.value, dict):
                attributes = payload.value
                if payload.truncated:
                    truncated.append("attributes")
        attributes.update(self.sdk_attributes)
        if config.capture_content and self.output_set_by_user:
            attributes[OUTPUT_SOURCE_ATTRIBUTE] = "set_output"
        if truncated:
            attributes[TRUNCATED_FIELDS_ATTRIBUTE] = truncated
        if attributes:
            span["attributes"] = attributes
        return span


# -- the tracer --------------------------------------------------------------


class Tracer:
    """The part of an AgentTrace the LLM wrappers and replay build on."""

    def __init__(
        self,
        config: Config,
        report: Report,
        exporter: Exporter | None,
        random: RandomBytes | None = None,
        clock: Callable[[], float] | None = None,
        monotonic: Callable[[], float] | None = None,
    ) -> None:
        self.config = config
        self.report = report
        self.exporter = exporter
        self.random = random or os.urandom
        #: Epoch milliseconds, and milliseconds that never go backwards.
        self.wall_ms = clock or (lambda: time.time() * 1000)
        self.monotonic_ms = monotonic or (lambda: time.perf_counter() * 1000)
        self.recording = config.enabled and exporter is not None
        self.storage: contextvars.ContextVar[SpanContext | None] = contextvars.ContextVar(
            "agenttrace_span", default=None
        )
        #: The replay whose function is running, until its root span claims it.
        self.replay_scope: contextvars.ContextVar[Any] = contextvars.ContextVar(
            "agenttrace_replay", default=None
        )
        self.active_replays = 0
        self._lock = threading.Lock()

    @property
    def capture_content(self) -> bool:
        return self.config.capture_content

    def active_span(self) -> RecordingSpan | None:
        context = self.storage.get()
        return context.span if context else None

    def start_span(self, request: StartSpanRequest) -> RecordingSpan | None:
        """A new span, or None if nothing is recorded. Never raises."""
        if not self.recording and self.active_replays == 0:
            return None
        try:
            parent = None if request.new_trace else self.storage.get()
            if parent is not None:
                if self.recording or parent.trace.replay is not None:
                    return self._create_span(request, parent.trace, parent.span)
                return None
            trace_id = new_trace_id(self.random)
            replay = self.replay_scope.get() if self.active_replays > 0 else None
            if replay is not None and not replay.claim_root(span_name_text(request.name), trace_id):
                replay = None  # A second trace in the replay: recorded as a normal one.
            if replay is None and not self.recording:
                return None
            trace = TraceState(trace_id, self.wall_ms(), self.monotonic_ms(), replay=replay)
            return self._create_span(request, trace, None)
        except Exception as error:
            self.report("internal", "Could not start a span; the function runs untraced", error)
            return None

    def _create_span(
        self, request: StartSpanRequest, trace: TraceState, parent: RecordingSpan | None
    ) -> RecordingSpan:
        span = RecordingSpan(self, request, trace, parent)
        if trace.replay is not None:
            span.replay = trace.replay.attach(span, parent, request)
        return span

    def activate(self, span: RecordingSpan) -> contextvars.Token[SpanContext | None]:
        return self.storage.set(span.context)

    def deactivate(self, token: contextvars.Token[SpanContext | None]) -> None:
        try:
            self.storage.reset(token)
        except Exception:
            # Reset from another context (a generator finished elsewhere): leave it.
            pass

    def settle_without_running(self, span: RecordingSpan) -> Any:
        """Ends a replayed span whose function is not called; returns or raises what the call does."""
        replay = span.replay
        if replay.action == "serve" and replay.source is not None:
            source_span = replay.source.span
            span.set_model(source_span.get("model"), source_span.get("provider"))
            ok, value = replay.session.served_outcome(replay.source)
        else:
            ok, value = False, replay.error or RuntimeError("agenttrace: replay refused this call")
        if ok:
            span.end(True, value)
            return value
        span.end(False, error=value)
        raise value

    def run(self, request: StartSpanRequest, fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
        """Calls fn in a new span and returns exactly what it returns."""
        span = self.start_span(request)
        if span is None:
            return fn(*args, **kwargs)
        if span.replay is not None and span.replay.action != "run":
            return self.settle_without_running(span)
        token = self.activate(span)
        try:
            result = fn(*args, **kwargs)
        except BaseException as error:
            span.end(False, error=error)
            raise
        finally:
            self.deactivate(token)
        span.end(True, result)
        return result

    async def run_async(
        self, request: StartSpanRequest, fn: Callable[..., Any], *args: Any, **kwargs: Any
    ) -> Any:
        """run() for a coroutine function: the span ends when the coroutine does."""
        span = self.start_span(request)
        if span is None:
            return await fn(*args, **kwargs)
        if span.replay is not None and span.replay.action != "run":
            return self.settle_without_running(span)
        token = self.activate(span)
        try:
            result = await fn(*args, **kwargs)
        except BaseException as error:
            span.end(False, error=error)
            raise
        finally:
            self.deactivate(token)
        span.end(True, result)
        return result


# -- the public API ----------------------------------------------------------


def _read_kind(raw: Any, fallback: str) -> str:
    return raw if raw in SPAN_KINDS else fallback


def _read_replay_choice(raw: Any) -> str | None:
    return raw if raw in ("cache", "rerun") else None


def _call_input(args: tuple[Any, ...], kwargs: dict[str, Any]) -> list[Any]:
    """A call's arguments as its input: the positional ones, then the keyword ones as one object."""
    return [*args, kwargs] if kwargs else list(args)


class SpanScope:
    """What trace(), span() and wrap() return: a context manager and a decorator in one.

    `with at.span("x") as span:` records the block; `@at.span("x")` records
    each call of the function. A `with` block cannot be skipped, so in a
    replay only decorated functions can be served from the recording.
    """

    def __init__(self, tracer: Tracer, name: Any, options: dict[str, Any], new_trace: bool, kind: str):
        self._tracer = tracer
        self._name = name
        self._options = options
        self._new_trace = new_trace
        self._default_kind = kind
        self._stack: list[tuple[RecordingSpan, contextvars.Token[SpanContext | None]]] = []

    def _request(self, name: Any, input: tuple[Any] | None, can_serve: bool) -> StartSpanRequest:
        options = self._options
        return StartSpanRequest(
            name=name,
            kind=_read_kind(options.get("kind"), self._default_kind),
            input=input,
            attributes=options.get("attributes"),
            new_trace=self._new_trace,
            replay=_read_replay_choice(options.get("replay")),
            can_serve=can_serve,
        )

    # As a context manager.

    def __enter__(self) -> SpanHandle:
        try:
            given = (("input" in self._options) and (self._options["input"],)) or None
            span = self._tracer.start_span(self._request(self._name, given, False))
            if span is None:
                return NOOP_SPAN_HANDLE
            if span.replay is not None and span.replay.action != "run":
                # A with block cannot be skipped: replay refused it, so it raises before running.
                self._tracer.settle_without_running(span)
            self._stack.append((span, self._tracer.activate(span)))
            return span.handle
        except Exception as error:
            if getattr(error, "__agenttrace_replay__", False):
                raise
            self._tracer.report("internal", "Could not start a span; the block runs untraced", error)
            return NOOP_SPAN_HANDLE

    def __exit__(self, exc_type: Any, exc: BaseException | None, tb: Any) -> bool:
        if not self._stack:
            return False
        span, token = self._stack.pop()
        self._tracer.deactivate(token)
        if exc is None:
            span.end(True, UNDEFINED)
        else:
            span.end(False, error=exc)
        return False

    async def __aenter__(self) -> SpanHandle:
        return self.__enter__()

    async def __aexit__(self, exc_type: Any, exc: BaseException | None, tb: Any) -> bool:
        return self.__exit__(exc_type, exc, tb)

    # As a decorator.

    def __call__(self, fn: F) -> F:
        if not callable(fn):
            return fn
        tracer = self._tracer
        name = self._name if self._name is not None else getattr(fn, "__name__", "anonymous")
        given = (("input" in self._options) and (self._options["input"],)) or None

        if inspect.iscoroutinefunction(fn):

            @functools.wraps(fn)
            async def async_wrapper(*args: Any, **kwargs: Any) -> Any:
                request = self._request(name, given or (_call_input(args, kwargs),), True)
                return await tracer.run_async(request, fn, *args, **kwargs)

            return async_wrapper  # type: ignore[return-value]

        @functools.wraps(fn)
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            request = self._request(name, given or (_call_input(args, kwargs),), True)
            return tracer.run(request, fn, *args, **kwargs)

        return wrapper  # type: ignore[return-value]


_instances: weakref.WeakSet[AgentTrace] = weakref.WeakSet()
_default_tracer: Tracer | None = None


def get_default_tracer() -> Tracer | None:
    """The most recently created AgentTrace's tracer: the LLM wrappers' default."""
    return _default_tracer


@atexit.register
def _flush_at_exit() -> None:
    for instance in list(_instances):
        try:
            instance.shutdown(timeout=EXIT_FLUSH_TIMEOUT)
        except Exception:
            pass


class AgentTrace:
    """The SDK. Never raises: without an API key, or with enabled=False, it records nothing
    and only runs what it is given.

    Options (all optional): api_key, base_url (default AGENTTRACE_API_KEY and
    AGENTTRACE_BASE_URL, then http://localhost:4000), enabled, capture_content,
    max_payload_bytes, max_queue_size, max_batch_size, max_batch_bytes,
    flush_interval (seconds), logger, transport.
    """

    def __init__(
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        *,
        enabled: bool = True,
        capture_content: bool = True,
        max_payload_bytes: int | None = None,
        max_queue_size: int | None = None,
        max_batch_size: int | None = None,
        max_batch_bytes: int | None = None,
        flush_interval: float | None = None,
        logger: Logger | None = None,
        transport: Transport | None = None,
        _deps: Mapping[str, Any] | None = None,
    ) -> None:
        global _default_tracer
        deps = dict(_deps or {})
        report = create_report(logger)
        try:
            config = resolve_config(
                {
                    "api_key": api_key,
                    "base_url": base_url,
                    "enabled": enabled,
                    "capture_content": capture_content,
                    "max_payload_bytes": max_payload_bytes,
                    "max_queue_size": max_queue_size,
                    "max_batch_size": max_batch_size,
                    "max_batch_bytes": max_batch_bytes,
                    "flush_interval": flush_interval,
                },
                deps.get("env", os.environ),
                report,
            )
            exporter = None
            if config.enabled:
                exporter = Exporter(
                    ExporterConfig(
                        endpoint=config.endpoint,
                        api_key=config.api_key,
                        max_queue_size=config.max_queue_size,
                        max_batch_size=config.max_batch_size,
                        max_batch_bytes=config.max_batch_bytes,
                        flush_interval=config.flush_interval,
                    ),
                    report,
                    transport=transport,
                    **{k: deps[k] for k in ("sleep", "jitter") if k in deps},
                )
        except Exception as error:
            report("internal", "AgentTrace could not start and records nothing", error)
            config = resolve_config({"enabled": False}, {}, lambda *_: None)
            exporter = None
        self._tracer = Tracer(
            config,
            report,
            exporter,
            random=deps.get("random"),
            clock=deps.get("clock"),
            monotonic=deps.get("monotonic"),
        )
        self._cassette_fetch = deps.get("cassette_fetch")
        _default_tracer = self._tracer
        _instances.add(self)

    @property
    def tracer(self) -> Tracer:
        return self._tracer

    def trace(self, name: Any = None, **options: Any) -> Any:
        """The root span of a new trace: `with at.trace("name", input=...) as span:`,
        `@at.trace` or `@at.trace("name", kind="agent")`."""
        if callable(name) and not isinstance(name, str):
            return SpanScope(self._tracer, None, options, True, "agent")(name)
        return SpanScope(self._tracer, name, options, True, "agent")

    def span(self, name: Any = None, **options: Any) -> Any:
        """A child of the active span (a new trace if there is none): `with at.span("x", kind="tool"):`,
        `@at.span` or `@at.span(kind="tool")`."""
        if callable(name) and not isinstance(name, str):
            return SpanScope(self._tracer, None, options, False, "function")(name)
        return SpanScope(self._tracer, name, options, False, "function")

    def wrap(self, fn: Any = None, *, name: str | None = None, **options: Any) -> Any:
        """A traced version of fn: each call is a span with the arguments as its input and the
        return value as its output. `at.wrap(fn)`, `@at.wrap` or `@at.wrap(kind="tool")`."""
        options.pop("input", None)
        if fn is None:
            return SpanScope(self._tracer, name, options, False, "function")
        return SpanScope(self._tracer, name, options, False, "function")(fn)

    def current_span(self) -> SpanHandle:
        """The active span's handle, or a no-op handle outside any span."""
        span = self._tracer.active_span()
        return span.handle if span is not None else NOOP_SPAN_HANDLE

    def flush(self, timeout: float | None = None) -> bool:
        """Sends every span ended so far. Never raises; False if the timeout passed first."""
        exporter = self._tracer.exporter
        return True if exporter is None else exporter.flush(timeout)

    def shutdown(self, timeout: float | None = None) -> bool:
        """Flushes, then stops: later spans run but are not recorded. Never raises."""
        self._tracer.recording = False
        exporter = self._tracer.exporter
        return True if exporter is None else exporter.shutdown(timeout)

    def stats(self) -> Stats:
        exporter = self._tracer.exporter
        return Stats(0, 0, 0) if exporter is None else exporter.stats()
