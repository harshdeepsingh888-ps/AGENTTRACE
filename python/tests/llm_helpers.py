"""Real openai and anthropic clients over a mock HTTP transport: no network."""

from __future__ import annotations

import importlib
import json
from collections.abc import Callable
from typing import Any


def http_module(provider: str) -> Any:
    """The HTTP library the provider SDK uses (httpx, or httpx2 in recent releases)."""
    base = importlib.import_module(f"{provider}._base_client")
    return getattr(base, "httpx2", None) or base.httpx


class MockLlm:
    """Answers each request with the next queued reply; records the requests."""

    def __init__(self, provider: str) -> None:
        self.provider = provider
        self.http = http_module(provider)
        self.requests: list[dict[str, Any]] = []
        self.replies: list[Callable[[], Any]] = []

    def json(self, body: dict[str, Any], status: int = 200) -> MockLlm:
        self.replies.append(lambda: self.http.Response(status, json=body))
        return self

    def sse(self, events: list[dict[str, Any]]) -> MockLlm:
        if self.provider == "openai":
            text = "".join(f"data: {json.dumps(event)}\n\n" for event in events) + "data: [DONE]\n\n"
        else:
            text = "".join(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events)
        self.replies.append(
            lambda: self.http.Response(200, content=text.encode(), headers={"content-type": "text/event-stream"})
        )
        return self

    def handler(self, request: Any) -> Any:
        self.requests.append({"url": str(request.url), "body": json.loads(request.content or b"null")})
        if not self.replies:
            raise AssertionError(f"unexpected request to {request.url}")
        return self.replies.pop(0)()

    def client(self, is_async: bool = False) -> Any:
        transport = self.http.MockTransport(self.handler)
        if self.provider == "openai":
            import openai

            cls = openai.AsyncOpenAI if is_async else openai.OpenAI
            http_client = (self.http.AsyncClient if is_async else self.http.Client)(transport=transport)
            return cls(api_key="sk-test", base_url="http://llm.test/v1", http_client=http_client, max_retries=0)
        import anthropic

        cls = anthropic.AsyncAnthropic if is_async else anthropic.Anthropic
        http_client = (self.http.AsyncClient if is_async else self.http.Client)(transport=transport)
        return cls(api_key="sk-test", base_url="http://llm.test", http_client=http_client, max_retries=0)


def chat_completion(content: str = "Sunny, 21°C", **extra: Any) -> dict[str, Any]:
    return {
        "id": "chatcmpl-1",
        "object": "chat.completion",
        "created": 1767225600,
        "model": "gpt-4o-mini-2024-07-18",
        "choices": [
            {"index": 0, "message": {"role": "assistant", "content": content}, "finish_reason": "stop",
             "logprobs": None}
        ],
        "usage": {"prompt_tokens": 12, "completion_tokens": 5, "total_tokens": 17},
        **extra,
    }


def chat_chunks() -> list[dict[str, Any]]:
    base = {"id": "chatcmpl-2", "object": "chat.completion.chunk", "created": 1767225600, "model": "gpt-4o-mini"}

    def chunk(delta: dict[str, Any], finish: str | None = None) -> dict[str, Any]:
        return {**base, "choices": [{"index": 0, "delta": delta, "finish_reason": finish, "logprobs": None}]}

    return [
        chunk({"role": "assistant", "content": ""}),
        chunk({"content": "Let me "}),
        chunk({"content": "check."}),
        chunk({"tool_calls": [{"index": 0, "id": "call_1", "type": "function",
                               "function": {"name": "get_weather", "arguments": ""}}]}),
        chunk({"tool_calls": [{"index": 0, "function": {"arguments": '{"city":'}}]}),
        chunk({"tool_calls": [{"index": 0, "function": {"arguments": '"Paris"}'}}]}),
        chunk({}, "tool_calls"),
        {**base, "choices": [], "usage": {"prompt_tokens": 20, "completion_tokens": 9, "total_tokens": 29}},
    ]


def response_object(text: str = "Hello") -> dict[str, Any]:
    return {
        "id": "resp_1",
        "object": "response",
        "created_at": 1767225600,
        "status": "completed",
        "model": "gpt-4.1",
        "output": [{"type": "message", "id": "msg_1", "status": "completed", "role": "assistant",
                    "content": [{"type": "output_text", "text": text, "annotations": []}]}],
        "usage": {"input_tokens": 7, "output_tokens": 2, "total_tokens": 9,
                  "input_tokens_details": {"cached_tokens": 0}, "output_tokens_details": {"reasoning_tokens": 0}},
        "error": None,
        "incomplete_details": None,
        "parallel_tool_calls": True,
        "tool_choice": "auto",
        "tools": [],
    }


def anthropic_message(**extra: Any) -> dict[str, Any]:
    return {
        "id": "msg_01",
        "type": "message",
        "role": "assistant",
        "model": "claude-sonnet-4-5",
        "content": [{"type": "text", "text": "Sunny in Paris."}],
        "stop_reason": "end_turn",
        "stop_sequence": None,
        "usage": {"input_tokens": 10, "output_tokens": 6, "cache_read_input_tokens": 100,
                  "cache_creation_input_tokens": 3},
        **extra,
    }


def anthropic_events() -> list[dict[str, Any]]:
    return [
        {"type": "message_start", "message": {
            "id": "msg_02", "type": "message", "role": "assistant", "model": "claude-sonnet-4-5", "content": [],
            "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 15, "output_tokens": 1}}},
        {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "Checking "}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "weather."}},
        {"type": "content_block_stop", "index": 0},
        {"type": "content_block_start", "index": 1,
         "content_block": {"type": "tool_use", "id": "toolu_1", "name": "get_weather", "input": {}}},
        {"type": "content_block_delta", "index": 1,
         "delta": {"type": "input_json_delta", "partial_json": '{"city": '}},
        {"type": "content_block_delta", "index": 1,
         "delta": {"type": "input_json_delta", "partial_json": '"Paris"}'}},
        {"type": "content_block_stop", "index": 1},
        {"type": "message_delta", "delta": {"stop_reason": "tool_use", "stop_sequence": None},
         "usage": {"output_tokens": 30}},
        {"type": "message_stop"},
    ]
