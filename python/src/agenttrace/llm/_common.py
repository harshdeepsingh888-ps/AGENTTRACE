"""What the OpenAI and Anthropic wrappers share (packages/sdk/src/llm/common.ts).

A wrapped method records one llm span per call. The value it returns stays
the provider's own object: a response is read, a stream is observed by
swapping the stream's own `_iterator` for one that also hands each chunk to
an accumulator. Nothing here raises into the caller except the provider's
own errors.
"""

from __future__ import annotations

import functools
import inspect
from collections.abc import Callable
from typing import Any, Protocol

from .._serialize import UNDEFINED, safe_getattr
from .._tracer import RecordingSpan, StartSpanRequest, Tracer, get_default_tracer

STREAM_INCOMPLETE_ATTRIBUTE = "agenttrace.stream.incomplete"
RESPONSE_ID_ATTRIBUTE = "gen_ai.response.id"
FINISH_REASONS_ATTRIBUTE = "gen_ai.response.finish_reasons"
#: Prompt tokens read from the provider's prompt cache: a part of the span's inputTokens.
CACHE_READ_TOKENS_ATTRIBUTE = "gen_ai.usage.cache_read.input_tokens"
#: Prompt tokens written to the provider's prompt cache: a part of the span's inputTokens.
CACHE_CREATION_TOKENS_ATTRIBUTE = "gen_ai.usage.cache_creation.input_tokens"
#: Anthropic: the part of the cache write kept for 5 minutes (named as Anthropic's own spans name it).
CACHE_CREATION_5M_TOKENS_ATTRIBUTE = "anthropic.usage.cache_creation.ephemeral_5m_input_tokens"
#: Anthropic: the part of the cache write kept for 1 hour.
CACHE_CREATION_1H_TOKENS_ATTRIBUTE = "anthropic.usage.cache_creation.ephemeral_1h_input_tokens"
#: OpenAI: the part of the cache write kept for 30 minutes (the default).
OPENAI_CACHE_CREATION_30M_TOKENS_ATTRIBUTE = "openai.usage.cache_creation.ttl_30m_input_tokens"
#: OpenAI: the part of the cache write kept for 12 hours.
OPENAI_CACHE_CREATION_12H_TOKENS_ATTRIBUTE = "openai.usage.cache_creation.ttl_12h_input_tokens"
#: The service tier the provider says served the call ("default", "flex", "priority", "standard", ...).
SERVICE_TIER_ATTRIBUTE = "agenttrace.llm.service_tier"
#: Anthropic: the speed mode the provider says served the call ("standard" or "fast").
SPEED_ATTRIBUTE = "agenttrace.llm.speed"

_WRAPPED_MARK = "__agenttrace_wrapped__"


class StreamAccumulator(Protocol):
    def add(self, chunk: dict[str, Any]) -> None: ...

    #: Records what the stream said; returns an exception when the stream reported a failure.
    def finish(self, span: RecordingSpan) -> BaseException | None: ...


class LlmAdapter(Protocol):
    provider: str

    def record_response(self, span: RecordingSpan, response: Any) -> BaseException | None: ...

    def create_stream_accumulator(self) -> StreamAccumulator: ...

    #: The served response, as plain JSON in the provider's wire shape.
    def replay_response(self, call: Any, params: dict[str, Any] | None) -> dict[str, Any]: ...

    def replay_events(self, call: Any, params: dict[str, Any] | None) -> list[dict[str, Any]]: ...

    #: The provider's own objects for served JSON (a response, a stream).
    def build_response(self, data: dict[str, Any], params: dict[str, Any] | None, is_async: bool) -> Any: ...

    def build_stream(self, events: list[dict[str, Any]], params: dict[str, Any] | None, is_async: bool) -> Any: ...


def as_record(value: Any) -> dict[str, Any] | None:
    """A response object as plain JSON, as it came over the wire; None if it is not an object."""
    if isinstance(value, dict):
        return value
    to_dict = safe_getattr(value, "model_dump")
    if callable(to_dict):
        try:
            dumped = to_dict(mode="json", exclude_unset=True, by_alias=True)
        except Exception:
            return None
        return dumped if isinstance(dumped, dict) else None
    return None


def as_list(value: Any) -> list[Any]:
    return value if isinstance(value, list) else []


def read_string(record: dict[str, Any] | None, key: str) -> str | None:
    value = record.get(key) if isinstance(record, dict) else None
    return value if isinstance(value, str) else None


def read_number(record: dict[str, Any] | None, key: str) -> int | float | None:
    value = record.get(key) if isinstance(record, dict) else None
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def is_record(value: Any) -> bool:
    return isinstance(value, dict)


def _is_not_given(value: Any) -> bool:
    return type(value).__name__ in ("NotGiven", "Omit")


def request_input(params: dict[str, Any]) -> dict[str, Any]:
    """The call's keyword arguments, without the providers' "not given" sentinels."""
    return {key: value for key, value in params.items() if not _is_not_given(value)}


def _resolve_tracer(agent_trace: Any) -> Tracer | None:
    if agent_trace is None:
        return get_default_tracer()
    tracer = safe_getattr(agent_trace, "tracer")
    return tracer if isinstance(tracer, Tracer) else None


class _StreamObservation:
    """Ends the span once, when the stream ends, fails, or is closed early."""

    def __init__(self, accumulator: StreamAccumulator, span: RecordingSpan, tracer: Tracer) -> None:
        self.accumulator = accumulator
        self.span = span
        self.tracer = tracer
        self.finished = False

    def add(self, chunk: Any) -> None:
        try:
            record = as_record(chunk)
            if record is not None:
                self.accumulator.add(record)
        except Exception as error:
            self.tracer.report("internal", "Could not read a streamed LLM chunk", error)

    def finish(self, error: BaseException | None, incomplete: bool) -> None:
        if self.finished:
            return
        self.finished = True
        failure: BaseException | None = None
        try:
            failure = self.accumulator.finish(self.span)
            if incomplete:
                self.span.set_sdk_attribute(STREAM_INCOMPLETE_ATTRIBUTE, True)
        except Exception as problem:
            self.tracer.report("internal", "Could not read a streamed LLM response", problem)
        if error is not None:
            self.span.end(False, error=error)
        elif failure is not None:
            self.span.end(False, error=failure)
        else:
            self.span.end(True, None)


def _observe_sync(iterator: Any, observation: _StreamObservation) -> Any:
    try:
        for chunk in iterator:
            observation.add(chunk)
            yield chunk
    except GeneratorExit:
        observation.finish(None, True)
        close = getattr(iterator, "close", None)
        if callable(close):
            close()
        raise
    except BaseException as error:
        observation.finish(error, False)
        raise
    observation.finish(None, False)


async def _observe_async(iterator: Any, observation: _StreamObservation) -> Any:
    try:
        async for chunk in iterator:
            observation.add(chunk)
            yield chunk
    except GeneratorExit:
        observation.finish(None, True)
        raise
    except BaseException as error:
        observation.finish(error, False)
        raise
    observation.finish(None, False)


def _instrument_stream(stream: Any, observation: _StreamObservation, is_async: bool) -> bool:
    """Swaps the provider stream's `_iterator`; False if this stream has none to swap."""
    try:
        original = stream._iterator
    except Exception:
        return False
    if original is None:
        return False
    try:
        stream._iterator = (
            _observe_async(original, observation) if is_async else _observe_sync(original, observation)
        )
    except Exception:
        return False
    close = safe_getattr(stream, "close")
    if callable(close):
        # Closed before the end (a break out of the loop): the span ends, marked incomplete.
        if is_async:

            async def closing() -> Any:
                observation.finish(None, True)
                return await close()

        else:

            def closing() -> Any:  # type: ignore[misc]
                observation.finish(None, True)
                return close()

        try:
            stream.close = closing
        except Exception:
            pass
    return True


def _on_response(
    adapter: LlmAdapter, tracer: Tracer, span: RecordingSpan, streamed: bool, value: Any, is_async: bool
) -> None:
    failure: BaseException | None = None
    try:
        if streamed and value is not None and not isinstance(value, (dict, list, str)):
            observation = _StreamObservation(adapter.create_stream_accumulator(), span, tracer)
            if _instrument_stream(value, observation, is_async):
                return
        failure = adapter.record_response(span, value)
    except Exception as error:
        tracer.report("internal", "Could not read an LLM response", error)
    if failure is not None:
        span.end(False, error=failure)
    else:
        span.end(True, None)


def _start(adapter: LlmAdapter, tracer: Tracer, params: dict[str, Any]) -> RecordingSpan | None:
    model = params.get("model")
    request_model = model if isinstance(model, str) else None
    try:
        span = tracer.start_span(
            StartSpanRequest(
                name=f"chat {request_model}" if request_model else "chat",
                kind="llm",
                input=(request_input(params),),
                new_trace=False,
                can_serve=True,
            )
        )
        if span is not None:
            span.set_model(request_model, adapter.provider)
        return span
    except Exception as error:
        tracer.report("internal", "Could not start an LLM span; the call runs untraced", error)
        return None


def _settle_from_recording(
    adapter: LlmAdapter, span: RecordingSpan, params: dict[str, Any], streamed: bool, is_async: bool
) -> Any:
    """The served value for a replayed call, or raises the recorded or replay error."""
    from .._replay_llm import settle_llm_from_recording

    return settle_llm_from_recording(adapter, span, params, streamed, is_async)


def trace_llm_call(
    adapter: LlmAdapter, original: Callable[..., Any], args: tuple[Any, ...], kwargs: dict[str, Any],
    agent_trace: Any,
) -> Any:
    tracer = _resolve_tracer(agent_trace)
    if tracer is None or not tracer.active:
        return original(*args, **kwargs)
    params = dict(kwargs)
    streamed = params.get("stream") is True
    span = _start(adapter, tracer, params)
    if span is None:
        return original(*args, **kwargs)
    if span.replay is not None and span.replay.action != "run":
        return _settle_from_recording(adapter, span, params, streamed, False)
    token = tracer.activate(span)
    try:
        result = original(*args, **kwargs)
    except BaseException as error:
        span.end(False, error=error)
        raise
    finally:
        tracer.deactivate(token)
    if inspect.iscoroutine(result):
        # An async method that did not look like one: observe its result when awaited.
        return _finish_when_awaited(adapter, tracer, span, streamed, result)
    _on_response(adapter, tracer, span, streamed, result, False)
    return result


async def _finish_when_awaited(
    adapter: LlmAdapter, tracer: Tracer, span: RecordingSpan, streamed: bool, pending: Any
) -> Any:
    try:
        result = await pending
    except BaseException as error:
        span.end(False, error=error)
        raise
    _on_response(adapter, tracer, span, streamed, result, True)
    return result


async def trace_llm_call_async(
    adapter: LlmAdapter, original: Callable[..., Any], args: tuple[Any, ...], kwargs: dict[str, Any],
    agent_trace: Any,
) -> Any:
    tracer = _resolve_tracer(agent_trace)
    if tracer is None or not tracer.active:
        return await original(*args, **kwargs)
    params = dict(kwargs)
    streamed = params.get("stream") is True
    span = _start(adapter, tracer, params)
    if span is None:
        return await original(*args, **kwargs)
    if span.replay is not None and span.replay.action != "run":
        return _settle_from_recording(adapter, span, params, streamed, True)
    token = tracer.activate(span)
    try:
        result = await original(*args, **kwargs)
    except BaseException as error:
        span.end(False, error=error)
        raise
    finally:
        tracer.deactivate(token)
    _on_response(adapter, tracer, span, streamed, result, True)
    return result


def resource_at(root: Any, path: tuple[str, ...]) -> Any:
    current = root
    for key in path:
        current = safe_getattr(current, key)
        if current is None or current is UNDEFINED:
            return None
    return current


def patch_method(resource: Any, method: str, adapter: LlmAdapter, agent_trace: Any) -> None:
    """Replaces resource.method on this instance with a traced version; idempotent."""
    if resource is None:
        return
    original = safe_getattr(resource, method)
    if not callable(original) or getattr(original, _WRAPPED_MARK, False):
        return
    try:
        is_async = inspect.iscoroutinefunction(original) or inspect.iscoroutinefunction(inspect.unwrap(original))
    except Exception:
        is_async = False
    if is_async:

        @functools.wraps(original)
        async def traced_async(*args: Any, **kwargs: Any) -> Any:
            return await trace_llm_call_async(adapter, original, args, kwargs, agent_trace)

        traced: Any = traced_async
    else:

        @functools.wraps(original)
        def traced_sync(*args: Any, **kwargs: Any) -> Any:
            return trace_llm_call(adapter, original, args, kwargs, agent_trace)

        traced = traced_sync
    try:
        setattr(traced, _WRAPPED_MARK, True)
        setattr(resource, method, traced)
    except Exception:
        pass
