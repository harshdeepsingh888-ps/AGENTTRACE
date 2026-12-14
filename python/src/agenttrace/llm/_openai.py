"""OpenAI: chat.completions.create and responses.create (packages/sdk/src/llm/openai*.ts)."""

from __future__ import annotations

from typing import Any

from .._tracer import RecordingSpan
from ._common import (
    CACHE_CREATION_TOKENS_ATTRIBUTE,
    CACHE_READ_TOKENS_ATTRIBUTE,
    FINISH_REASONS_ATTRIBUTE,
    OPENAI_CACHE_CREATION_12H_TOKENS_ATTRIBUTE,
    OPENAI_CACHE_CREATION_30M_TOKENS_ATTRIBUTE,
    RESPONSE_ID_ATTRIBUTE,
    SERVICE_TIER_ATTRIBUTE,
    as_list,
    as_record,
    patch_method,
    read_number,
    read_string,
    resource_at,
)
from ._recorded import (
    RecordedLlmCall,
    created_seconds,
    recorded_finish_reasons,
    recorded_id,
    recorded_model,
    recorded_number,
    recorded_string,
)

# -- chat completions --------------------------------------------------------

#: cache_write_tokens_details keys, and the attributes they are recorded as.
_CACHE_WRITE_SPLIT = (
    ("ttl_30m_tokens", OPENAI_CACHE_CREATION_30M_TOKENS_ATTRIBUTE),
    ("ttl_12h_tokens", OPENAI_CACHE_CREATION_12H_TOKENS_ATTRIBUTE),
)


def _record_openai_usage(span: RecordingSpan, usage: Any, input_key: str, output_key: str, details_key: str) -> None:
    """The input count already includes the cached prompt tokens and the tokens written to the cache
    (OpenAI bills each input token at one rate: uncached, cached or cache write); those parts are kept
    as attributes when the response reports them, 0 included."""
    if not isinstance(usage, dict):
        return
    span.set_usage(input_tokens=read_number(usage, input_key), output_tokens=read_number(usage, output_key))
    details = usage.get(details_key)
    cached = read_number(details, "cached_tokens") if isinstance(details, dict) else None
    if cached is not None:
        span.set_sdk_attribute(CACHE_READ_TOKENS_ATTRIBUTE, cached)
    if not isinstance(details, dict):
        return
    written = read_number(details, "cache_write_tokens")
    if written is not None:
        span.set_sdk_attribute(CACHE_CREATION_TOKENS_ATTRIBUTE, written)
    split = details.get("cache_write_tokens_details")
    if isinstance(split, dict):
        for key, attribute in _CACHE_WRITE_SPLIT:
            tokens = read_number(split, key)
            if tokens is not None:
                span.set_sdk_attribute(attribute, tokens)


def _replay_cached_details(call: RecordedLlmCall) -> dict[str, Any] | None:
    """The prompt or input token details a served response carries: the cached and cache-write
    counts recorded, if any were."""
    details: dict[str, Any] = {}
    cached = recorded_number(call, CACHE_READ_TOKENS_ATTRIBUTE)
    if cached is not None:
        details["cached_tokens"] = cached
    written = recorded_number(call, CACHE_CREATION_TOKENS_ATTRIBUTE)
    if written is not None:
        details["cache_write_tokens"] = written
    split = {
        key: tokens for key, attribute in _CACHE_WRITE_SPLIT if (tokens := recorded_number(call, attribute)) is not None
    }
    if split:
        details["cache_write_tokens_details"] = split
    return details or None


def _record_service_tier(span: RecordingSpan, tier: str | None) -> None:
    """The service tier a response says served it, verbatim. "auto" is a value of the request,
    not a tier, so it is never recorded."""
    if tier is not None and tier != "auto":
        span.set_sdk_attribute(SERVICE_TIER_ATTRIBUTE, tier)


def _replay_service_tier(call: RecordedLlmCall) -> dict[str, Any]:
    """The service_tier field of a served response: the recorded tier, or no field."""
    tier = recorded_string(call, SERVICE_TIER_ATTRIBUTE)
    return {} if tier is None else {"service_tier": tier}


def _record_usage(span: RecordingSpan, usage: Any) -> None:
    _record_openai_usage(span, usage, "prompt_tokens", "completion_tokens", "prompt_tokens_details")


def _choices_output(messages: list[Any]) -> Any:
    return messages[0] if len(messages) == 1 else messages


def _record_finish_reasons(span: RecordingSpan, reasons: list[str | None]) -> None:
    known = [reason for reason in reasons if reason is not None]
    if known:
        span.set_sdk_attribute(FINISH_REASONS_ATTRIBUTE, known)


class _ChatAccumulator:
    def __init__(self) -> None:
        self.choices: dict[int, dict[str, Any]] = {}
        self.model: str | None = None
        self.id: str | None = None
        self.usage: Any = None
        self.service_tier: str | None = None

    def add(self, chunk: dict[str, Any]) -> None:
        self.model = read_string(chunk, "model") or self.model
        self.id = read_string(chunk, "id") or self.id
        # Every chunk can say it; the last one that does has the final word.
        tier = read_string(chunk, "service_tier")
        self.service_tier = tier if tier is not None else self.service_tier
        if isinstance(chunk.get("usage"), dict):
            self.usage = chunk["usage"]
        for choice in as_list(chunk.get("choices")):
            if not isinstance(choice, dict):
                continue
            index = read_number(choice, "index") or 0
            state = self.choices.get(index)
            if state is None:
                state = {"role": None, "content": "", "saw_content": False, "refusal": "",
                         "tool_calls": {}, "finish_reason": None}
                self.choices[index] = state
            state["finish_reason"] = read_string(choice, "finish_reason") or state["finish_reason"]
            delta = choice.get("delta")
            if not isinstance(delta, dict):
                continue
            state["role"] = read_string(delta, "role") or state["role"]
            content = read_string(delta, "content")
            if content is not None:
                state["content"] += content
                state["saw_content"] = True
            state["refusal"] += read_string(delta, "refusal") or ""
            for call in as_list(delta.get("tool_calls")):
                if not isinstance(call, dict):
                    continue
                call_index = read_number(call, "index") or 0
                tool = state["tool_calls"].setdefault(
                    call_index, {"id": None, "type": None, "name": "", "arguments": ""}
                )
                tool["id"] = read_string(call, "id") or tool["id"]
                tool["type"] = read_string(call, "type") or tool["type"]
                fn = call.get("function")
                if isinstance(fn, dict):
                    tool["name"] += read_string(fn, "name") or ""
                    tool["arguments"] += read_string(fn, "arguments") or ""

    def finish(self, span: RecordingSpan) -> BaseException | None:
        span.set_model(self.model)
        _record_usage(span, self.usage)
        _record_service_tier(span, self.service_tier)
        if self.id is not None:
            span.set_sdk_attribute(RESPONSE_ID_ATTRIBUTE, self.id)
        ordered = [self.choices[index] for index in sorted(self.choices)]
        _record_finish_reasons(span, [state["finish_reason"] for state in ordered])
        if not ordered:
            return None
        messages = []
        for state in ordered:
            message: dict[str, Any] = {
                "role": state["role"] or "assistant",
                "content": state["content"] if state["saw_content"] else None,
            }
            if state["refusal"]:
                message["refusal"] = state["refusal"]
            if state["tool_calls"]:
                message["tool_calls"] = [
                    {
                        **({"id": call["id"]} if call["id"] is not None else {}),
                        "type": call["type"] or "function",
                        "function": {"name": call["name"], "arguments": call["arguments"]},
                    }
                    for _, call in sorted(state["tool_calls"].items())
                ]
            messages.append(message)
        span.set_output(_choices_output(messages))
        return None


def _recorded_messages(output: Any) -> list[dict[str, Any]]:
    if isinstance(output, list):
        return [item for item in output if isinstance(item, dict)]
    return [output] if isinstance(output, dict) else []


def _chat_usage(call: RecordedLlmCall) -> dict[str, Any]:
    prompt = call.input_tokens or 0
    completion = call.output_tokens or 0
    usage: dict[str, Any] = {"prompt_tokens": prompt, "completion_tokens": completion,
                             "total_tokens": prompt + completion}
    details = _replay_cached_details(call)
    if details is not None:
        usage["prompt_tokens_details"] = details
    return usage


class OpenAIChatAdapter:
    provider = "openai"

    def record_response(self, span: RecordingSpan, response: Any) -> BaseException | None:
        record = as_record(response)
        if record is None:
            if response is not None:
                span.set_output(response)
            return None
        span.set_model(read_string(record, "model"))
        _record_usage(span, record.get("usage"))
        _record_service_tier(span, read_string(record, "service_tier"))
        response_id = read_string(record, "id")
        if response_id is not None:
            span.set_sdk_attribute(RESPONSE_ID_ATTRIBUTE, response_id)
        choices = [choice for choice in as_list(record.get("choices")) if isinstance(choice, dict)]
        if not choices:
            span.set_output(record)
            return None
        _record_finish_reasons(span, [read_string(choice, "finish_reason") for choice in choices])
        span.set_output(_choices_output([choice.get("message") for choice in choices]))
        return None

    def create_stream_accumulator(self) -> _ChatAccumulator:
        return _ChatAccumulator()

    def replay_response(self, call: RecordedLlmCall, params: dict[str, Any] | None) -> dict[str, Any]:
        if isinstance(call.output, dict) and isinstance(call.output.get("choices"), list):
            return call.output
        reasons = recorded_finish_reasons(call)
        return {
            "id": recorded_id(call, "chatcmpl-replay-"),
            "object": "chat.completion",
            "created": created_seconds(call),
            "model": recorded_model(call, params),
            "choices": [
                {
                    "index": index,
                    "message": message,
                    "finish_reason": reasons[index] if index < len(reasons) else "stop",
                    "logprobs": None,
                }
                for index, message in enumerate(_recorded_messages(call.output))
            ],
            "usage": _chat_usage(call),
            **_replay_service_tier(call),
        }

    def replay_events(self, call: RecordedLlmCall, params: dict[str, Any] | None) -> list[dict[str, Any]]:
        base = {
            "id": recorded_id(call, "chatcmpl-replay-"),
            "object": "chat.completion.chunk",
            "created": created_seconds(call),
            "model": recorded_model(call, params),
            **_replay_service_tier(call),
        }
        reasons = recorded_finish_reasons(call)

        def chunk(index: int, delta: dict[str, Any], finish_reason: str | None) -> dict[str, Any]:
            return {**base, "choices": [
                {"index": index, "delta": delta, "logprobs": None, "finish_reason": finish_reason}
            ]}

        chunks: list[dict[str, Any]] = []
        for index, message in enumerate(_recorded_messages(call.output)):
            content = message.get("content")
            first: dict[str, Any] = {
                "role": read_string(message, "role") or "assistant",
                "content": content if isinstance(content, str) else None,
            }
            refusal = read_string(message, "refusal")
            if refusal:
                first["refusal"] = refusal
            chunks.append(chunk(index, first, None))
            tool_calls = [call for call in as_list(message.get("tool_calls")) if isinstance(call, dict)]
            if tool_calls:
                deltas = []
                for call_index, tool_call in enumerate(tool_calls):
                    fn = tool_call.get("function") if isinstance(tool_call.get("function"), dict) else {}
                    entry: dict[str, Any] = {"index": call_index}
                    if read_string(tool_call, "id") is not None:
                        entry["id"] = tool_call["id"]
                    entry["type"] = read_string(tool_call, "type") or "function"
                    entry["function"] = {
                        "name": read_string(fn, "name") or "",
                        "arguments": read_string(fn, "arguments") or "",
                    }
                    deltas.append(entry)
                chunks.append(chunk(index, {"tool_calls": deltas}, None))
            chunks.append(chunk(index, {}, reasons[index] if index < len(reasons) else "stop"))
        stream_options = (params or {}).get("stream_options")
        if isinstance(stream_options, dict) and stream_options.get("include_usage") is True:
            chunks.append({**base, "choices": [], "usage": _chat_usage(call)})
        return chunks

    def build_response(self, data: dict[str, Any], params: dict[str, Any] | None, is_async: bool) -> Any:
        return _construct("openai.types.chat", "ChatCompletion", data)

    def build_stream(self, events: list[dict[str, Any]], params: dict[str, Any] | None, is_async: bool) -> Any:
        from .._replay_llm import ReplayAsyncStream, ReplayStream

        items = [_construct("openai.types.chat", "ChatCompletionChunk", event) for event in events]
        return ReplayAsyncStream(items) if is_async else ReplayStream(items)


def _construct(module: str, name: str, data: dict[str, Any]) -> Any:
    """The provider's own model for served JSON; the JSON itself if the provider is not installed."""
    try:
        import importlib

        from openai._models import construct_type

        return construct_type(type_=getattr(importlib.import_module(module), name), value=data)
    except Exception:
        return data


# -- responses ---------------------------------------------------------------

_FINAL_EVENTS = {"response.completed", "response.incomplete", "response.failed"}
_START_EVENTS = {"response.created", "response.in_progress"}


def _response_failure(response: dict[str, Any]) -> BaseException:
    details = response.get("error")
    message = read_string(details, "message") if isinstance(details, dict) else None
    code = read_string(details, "code") if isinstance(details, dict) else None
    error_class = type(code or "ResponseFailed", (Exception,), {})
    return error_class(message or "The response failed")


def _record_identity(span: RecordingSpan, response: dict[str, Any]) -> None:
    span.set_model(read_string(response, "model"))
    response_id = read_string(response, "id")
    if response_id is not None:
        span.set_sdk_attribute(RESPONSE_ID_ATTRIBUTE, response_id)


def _record_response_object(span: RecordingSpan, response: dict[str, Any]) -> BaseException | None:
    _record_identity(span, response)
    _record_openai_usage(span, response.get("usage"), "input_tokens", "output_tokens", "input_tokens_details")
    _record_service_tier(span, read_string(response, "service_tier"))
    status = read_string(response, "status")
    incomplete = response.get("incomplete_details")
    reason = (read_string(incomplete, "reason") if isinstance(incomplete, dict) else None) or status
    if reason is not None:
        span.set_sdk_attribute(FINISH_REASONS_ATTRIBUTE, [reason])
    span.set_output(response.get("output", response))
    return _response_failure(response) if status == "failed" else None


class _ResponsesAccumulator:
    def __init__(self) -> None:
        self.started: dict[str, Any] | None = None
        self.final: dict[str, Any] | None = None
        self.text = ""
        self.saw_text = False

    def add(self, event: dict[str, Any]) -> None:
        event_type = read_string(event, "type") or ""
        if event_type in _FINAL_EVENTS or event_type in _START_EVENTS:
            response = event.get("response")
            if isinstance(response, dict):
                if event_type in _FINAL_EVENTS:
                    self.final = response
                else:
                    self.started = response
        elif event_type == "response.output_text.delta":
            delta = read_string(event, "delta")
            if delta is not None:
                self.text += delta
                self.saw_text = True

    def finish(self, span: RecordingSpan) -> BaseException | None:
        if self.final is not None:
            return _record_response_object(span, self.final)
        if self.started is not None:
            _record_identity(span, self.started)
        if self.saw_text:
            span.set_output(self.text)
        return None


def _output_text(items: list[Any]) -> str:
    texts = []
    for item in items:
        if not isinstance(item, dict) or read_string(item, "type") != "message":
            continue
        for part in as_list(item.get("content")):
            if isinstance(part, dict) and read_string(part, "type") == "output_text":
                texts.append(read_string(part, "text") or "")
    return "".join(texts)


def _wire_response(call: RecordedLlmCall, params: dict[str, Any] | None) -> dict[str, Any]:
    if isinstance(call.output, dict) and read_string(call.output, "object") == "response":
        return call.output
    reasons = recorded_finish_reasons(call)
    reason = reasons[0] if reasons else None
    incomplete = reason is not None and reason != "completed"
    tokens_in = call.input_tokens or 0
    tokens_out = call.output_tokens or 0
    usage: dict[str, Any] = {"input_tokens": tokens_in, "output_tokens": tokens_out,
                             "total_tokens": tokens_in + tokens_out}
    details = _replay_cached_details(call)
    if details is not None:
        usage["input_tokens_details"] = details
    return {
        "id": recorded_id(call, "resp_replay_"),
        "object": "response",
        "created_at": created_seconds(call),
        "status": "incomplete" if incomplete else "completed",
        "model": recorded_model(call, params),
        "output": call.output if isinstance(call.output, list) else [],
        "usage": usage,
        "error": None,
        "incomplete_details": {"reason": reason} if incomplete else None,
        **_replay_service_tier(call),
    }


class OpenAIResponsesAdapter:
    provider = "openai"

    def record_response(self, span: RecordingSpan, response: Any) -> BaseException | None:
        record = as_record(response)
        if record is None:
            if response is not None:
                span.set_output(response)
            return None
        return _record_response_object(span, record)

    def create_stream_accumulator(self) -> _ResponsesAccumulator:
        return _ResponsesAccumulator()

    def replay_response(self, call: RecordedLlmCall, params: dict[str, Any] | None) -> dict[str, Any]:
        response = _wire_response(call, params)
        return {**response, "output_text": _output_text(as_list(response.get("output")))}

    def replay_events(self, call: RecordedLlmCall, params: dict[str, Any] | None) -> list[dict[str, Any]]:
        response = _wire_response(call, params)
        events: list[dict[str, Any]] = []

        def emit(event_type: str, fields: dict[str, Any]) -> None:
            events.append({"type": event_type, "sequence_number": len(events), **fields})

        emit("response.created", {"response": {
            **response, "status": "in_progress", "output": [], "usage": None, "incomplete_details": None,
        }})
        for output_index, item in enumerate(as_list(response.get("output"))):
            if not isinstance(item, dict):
                continue
            item_type = read_string(item, "type")
            item_id = read_string(item, "id")
            if item_type == "message":
                emit("response.output_item.added", {
                    "output_index": output_index, "item": {**item, "status": "in_progress", "content": []},
                })
                for content_index, part in enumerate(as_list(item.get("content"))):
                    where = {"item_id": item_id, "output_index": output_index, "content_index": content_index}
                    part_type = read_string(part, "type") if isinstance(part, dict) else None
                    if isinstance(part, dict) and part_type == "output_text":
                        text = read_string(part, "text") or ""
                        emit("response.content_part.added",
                             {**where, "part": {**part, "text": "", "annotations": []}})
                        emit("response.output_text.delta", {**where, "delta": text, "logprobs": []})
                        emit("response.output_text.done", {**where, "text": text, "logprobs": []})
                    elif isinstance(part, dict) and part_type == "refusal":
                        refusal = read_string(part, "refusal") or ""
                        emit("response.content_part.added", {**where, "part": {**part, "refusal": ""}})
                        emit("response.refusal.delta", {**where, "delta": refusal})
                        emit("response.refusal.done", {**where, "refusal": refusal})
                    else:
                        emit("response.content_part.added", {**where, "part": part})
                    emit("response.content_part.done", {**where, "part": part})
            elif item_type == "function_call":
                arguments = read_string(item, "arguments") or ""
                emit("response.output_item.added", {
                    "output_index": output_index, "item": {**item, "status": "in_progress", "arguments": ""},
                })
                emit("response.function_call_arguments.delta",
                     {"item_id": item_id, "output_index": output_index, "delta": arguments})
                emit("response.function_call_arguments.done",
                     {"item_id": item_id, "output_index": output_index, "arguments": arguments})
            else:
                emit("response.output_item.added", {"output_index": output_index, "item": item})
            emit("response.output_item.done", {"output_index": output_index, "item": item})
        final = "response.incomplete" if read_string(response, "status") == "incomplete" else "response.completed"
        emit(final, {"response": response})
        return events

    def build_response(self, data: dict[str, Any], params: dict[str, Any] | None, is_async: bool) -> Any:
        # output_text is a property of the SDK's Response model, not a field.
        fields = {key: value for key, value in data.items() if key != "output_text"}
        built = _construct("openai.types.responses", "Response", fields)
        return data if built is fields else built

    def build_stream(self, events: list[dict[str, Any]], params: dict[str, Any] | None, is_async: bool) -> Any:
        from .._replay_llm import ReplayAsyncStream, ReplayStream

        items = [_construct_event(event) for event in events]
        return ReplayAsyncStream(items) if is_async else ReplayStream(items)


def _construct_event(event: dict[str, Any]) -> Any:
    try:
        from openai._models import construct_type
        from openai.types.responses import ResponseStreamEvent

        return construct_type(type_=ResponseStreamEvent, value=event)
    except Exception:
        return event


CHAT_ADAPTER = OpenAIChatAdapter()
RESPONSES_ADAPTER = OpenAIResponsesAdapter()


def wrap_openai(client: Any, agent_trace: Any = None) -> Any:
    """Records chat.completions.create and responses.create calls of an OpenAI or AsyncOpenAI
    client as llm spans. Returns the same client."""
    patch_method(resource_at(client, ("chat", "completions")), "create", CHAT_ADAPTER, agent_trace)
    patch_method(resource_at(client, ("responses",)), "create", RESPONSES_ADAPTER, agent_trace)
    return client
