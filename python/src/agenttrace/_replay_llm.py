"""LLM calls served from a recording: responses and streams rebuilt in the provider's shapes."""

from __future__ import annotations

from collections.abc import AsyncIterator, Iterator
from typing import Any

from .llm._recorded import RecordedLlmCall

_NO_METHOD = "agenttrace: a stream served from a replay recording has no {}; iterate it instead"


class ReplayStream:
    """A served stream: iterate it (or use it as a context manager) like the provider's Stream."""

    response = None

    def __init__(self, items: list[Any]) -> None:
        self._items = items
        self._iterator: Iterator[Any] | None = None
        self._closed = False

    def _events(self) -> Iterator[Any]:
        for item in self._items:
            if self._closed:
                return
            yield item

    def __iter__(self) -> Iterator[Any]:
        if self._iterator is not None:
            raise RuntimeError("Cannot iterate over a consumed stream")
        self._iterator = self._events()
        return self._iterator

    def __next__(self) -> Any:
        if self._iterator is None:
            self._iterator = self._events()
        return next(self._iterator)

    def close(self) -> None:
        self._closed = True

    def __enter__(self) -> ReplayStream:
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()

    def until_done(self) -> ReplayStream:
        for _ in self:
            pass
        return self

    def tee(self, *_: Any) -> Any:
        raise RuntimeError(_NO_METHOD.format("tee()"))


class ReplayAsyncStream:
    """A served async stream: `async for` it like the provider's AsyncStream."""

    response = None

    def __init__(self, items: list[Any]) -> None:
        self._items = items
        self._iterator: AsyncIterator[Any] | None = None
        self._closed = False

    async def _events(self) -> AsyncIterator[Any]:
        for item in self._items:
            if self._closed:
                return
            yield item

    def __aiter__(self) -> AsyncIterator[Any]:
        if self._iterator is not None:
            raise RuntimeError("Cannot iterate over a consumed stream")
        self._iterator = self._events()
        return self._iterator

    async def __anext__(self) -> Any:
        if self._iterator is None:
            self._iterator = self._events()
        return await self._iterator.__anext__()

    async def close(self) -> None:
        self._closed = True

    async def __aenter__(self) -> ReplayAsyncStream:
        return self

    async def __aexit__(self, *exc: Any) -> None:
        await self.close()

    def tee(self, *_: Any) -> Any:
        raise RuntimeError(_NO_METHOD.format("tee()"))


def settle_llm_from_recording(adapter: Any, span: Any, params: dict[str, Any], streamed: bool, is_async: bool) -> Any:
    """Ends a replayed llm span without calling the provider; returns the served value or raises."""
    replay = span.replay
    source = replay.source
    if replay.action == "serve" and source is not None:
        ok, value = replay.session.served_outcome(source)
        if ok:
            recorded = source.span
            usage = recorded.get("usage") or {}
            call = RecordedLlmCall(
                span_id=recorded["spanId"],
                output=value,
                model=recorded.get("model"),
                start_time=recorded.get("startTime", ""),
                attributes=recorded.get("attributes") or {},
                input_tokens=usage.get("inputTokens"),
                output_tokens=usage.get("outputTokens"),
            )
            if streamed:
                result = adapter.build_stream(adapter.replay_events(call, params), params, is_async)
            else:
                result = adapter.build_response(adapter.replay_response(call, params), params, is_async)
            span.set_model(recorded.get("model"), recorded.get("provider") or adapter.provider)
            span.set_output(value)
            span.end(True, None)
            return result
        span.end(False, error=value)
        raise value
    error = replay.error or RuntimeError("agenttrace: replay refused this call")
    span.end(False, error=error)
    raise error
