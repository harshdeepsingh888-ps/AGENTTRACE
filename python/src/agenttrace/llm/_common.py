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
from collections.abc import Callable, Mapping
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
#: The header the providers' with_raw_response ("true", "raw") and with_streaming_response ("stream") add to a call:
#: the method then returns the raw HTTP response, whose parse() gives the usual value.
RAW_RESPONSE_HEADER = "X-Stainless-Raw-Response"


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


#: Keyword arguments that say how to send a call, not what to ask: never recorded, as the TypeScript SDK never
#: records its transport options. A User-Agent (which the OpenAI Agents SDK sets per version), the raw-response
#: header of with_raw_response and with_streaming_response, or a timeout then leave the recorded input, and its
#: hash, unchanged. extra_body is kept: its fields go into the request body the model receives.
TRANSPORT_OPTIONS = frozenset({"extra_headers", "extra_query", "timeout"})


def request_input(params: dict[str, Any]) -> dict[str, Any]:
    """The call's keyword arguments, without the providers' "not given" sentinels and the transport options."""
    return {
        key: value for key, value in params.items() if key not in TRANSPORT_OPTIONS and not _is_not_given(value)
    }


def raw_response_mode(params: dict[str, Any]) -> str | None:
    """"true" (with_raw_response, legacy), "raw" or "stream" (with_streaming_response); None for a plain call."""
    headers = params.get("extra_headers")
    if not isinstance(headers, Mapping):
        return None
    value = headers.get(RAW_RESPONSE_HEADER)
    return value if isinstance(value, str) and value else None


def _parse_is_async(mode: str, is_async: bool) -> bool:
    # The legacy raw response ("true") parses synchronously, even from an async client.
    return is_async and mode != "true"


class ServedRawResponse:
    """Stands in for the raw HTTP response of a call served from a recording, for code that called
    with_raw_response or with_streaming_response: parse() returns the served value. There was no HTTP exchange,
    so there is no request ID, the headers are empty and the status is 200."""

    request_id: str | None = None
    status_code = 200
    http_response: Any = None
    retries_taken = 0

    def __init__(self, value: Any, async_parse: bool) -> None:
        self._value = value
        self.headers: dict[str, str] = {}
        self.is_closed = False
        if async_parse:
            self.parse = self._parse_async  # type: ignore[method-assign]
            self.close = self._close_async  # type: ignore[method-assign]

    def parse(self, *, to: Any = None) -> Any:
        return self._value

    async def _parse_async(self, *, to: Any = None) -> Any:
        return self._value

    def close(self) -> None:
        self.is_closed = True

    async def _close_async(self) -> None:
        self.is_closed = True


def _observe_raw(
    adapter: LlmAdapter, tracer: Tracer, span: RecordingSpan, streamed: bool, raw: Any, mode: str, is_async: bool
) -> None:
    """Reads the value the raw response's parse() returns, as a plain call's return value is read. The span ends
    then; a raw response never parsed sends no span, as a plain call whose result is never read."""
    parse = safe_getattr(raw, "parse")
    if not callable(parse):
        _on_response(adapter, tracer, span, streamed, raw, is_async)
        return
    settled = False

    def settle(value: Any, custom_type: bool) -> None:
        nonlocal settled
        if settled:
            return
        settled = True
        if custom_type:
            # parse(to=...): a type of the caller's choosing, which the adapter cannot read.
            span.end(True, None)
        else:
            _on_response(adapter, tracer, span, streamed, value, is_async)

    def fail(error: BaseException) -> None:
        nonlocal settled
        if not settled:
            settled = True
            span.end(False, error=error)

    if _parse_is_async(mode, is_async):

        async def parse_async(*args: Any, **kwargs: Any) -> Any:
            try:
                value = await parse(*args, **kwargs)
            except BaseException as error:
                fail(error)
                raise
            settle(value, kwargs.get("to") is not None)
            return value

        replacement: Any = parse_async
    else:

        def parse_sync(*args: Any, **kwargs: Any) -> Any:
            try:
                value = parse(*args, **kwargs)
            except BaseException as error:
                fail(error)
                raise
            settle(value, kwargs.get("to") is not None)
            return value

        replacement = parse_sync
    try:
        raw.parse = replacement
    except Exception:
        _on_response(adapter, tracer, span, streamed, raw, is_async)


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
    raw_mode = raw_response_mode(params)
    if span.replay is not None and span.replay.action != "run":
        served = _settle_from_recording(adapter, span, params, streamed, False)
        return served if raw_mode is None else ServedRawResponse(served, _parse_is_async(raw_mode, False))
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
        return _finish_when_awaited(adapter, tracer, span, streamed, result, raw_mode)
    if raw_mode is not None:
        _observe_raw(adapter, tracer, span, streamed, result, raw_mode, False)
    else:
        _on_response(adapter, tracer, span, streamed, result, False)
    return result


async def _finish_when_awaited(
    adapter: LlmAdapter, tracer: Tracer, span: RecordingSpan, streamed: bool, pending: Any, raw_mode: str | None
) -> Any:
    try:
        result = await pending
    except BaseException as error:
        span.end(False, error=error)
        raise
    if raw_mode is not None:
        _observe_raw(adapter, tracer, span, streamed, result, raw_mode, True)
    else:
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
    raw_mode = raw_response_mode(params)
    if span.replay is not None and span.replay.action != "run":
        served = _settle_from_recording(adapter, span, params, streamed, True)
        return served if raw_mode is None else ServedRawResponse(served, _parse_is_async(raw_mode, True))
    token = tracer.activate(span)
    try:
        result = await original(*args, **kwargs)
    except BaseException as error:
        span.end(False, error=error)
        raise
    finally:
        tracer.deactivate(token)
    if raw_mode is not None:
        _observe_raw(adapter, tracer, span, streamed, result, raw_mode, True)
    else:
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
