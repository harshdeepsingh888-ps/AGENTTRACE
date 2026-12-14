"""A small weather agent traced with the AgentTrace Python SDK: the Python twin of examples/basic-agent.

agent -> llm (asks for get_weather) -> tool (times out) -> tool (retried, succeeds) -> llm (answers).
Every step is a span: the agent through at.trace, the LLM calls through wrap_openai, the tool through
at.wrap. The tool is kind "tool", so a replay serves it from the recording before the replay point
and never repeats it by accident.

The model is a scripted fake: a real openai.OpenAI client whose HTTP requests are answered here,
so the example needs no network and no OpenAI API key.
"""

from __future__ import annotations

import importlib
import json
import re
import time
from collections.abc import Callable
from typing import Any

import openai

from agenttrace import AgentTrace, wrap_openai

MODEL = "gpt-4o-mini"
#: The dated model name a provider reports for the "gpt-4o-mini" alias.
FAKE_MODEL_VERSION = "gpt-4o-mini-2024-07-18"
#: Token counts the fake reports: first the tool call, then the answer.
FAKE_USAGE = (
    {"prompt_tokens": 62, "completion_tokens": 18},
    {"prompt_tokens": 104, "completion_tokens": 21},
)
QUESTION = "Do I need an umbrella in Oslo today?"

WEATHER_TOOL = {
    "type": "function",
    "function": {
        "name": "get_weather",
        "description": "Current weather for a city",
        "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]},
    },
}

WeatherApi = Callable[[str], dict[str, Any]]


class WeatherTimeoutError(Exception):
    pass


def create_weather_api() -> WeatherApi:
    """A weather API that times out on its first call, as real ones sometimes do."""
    calls = 0

    def get_weather(city: str) -> dict[str, Any]:
        nonlocal calls
        calls += 1
        time.sleep(0.02)
        if calls == 1:
            raise WeatherTimeoutError(f"weather API timed out for {city}")
        return {"city": city, "temperature_c": 14, "conditions": "light rain"}

    return get_weather


def create_fixed_weather_api() -> WeatherApi:
    """The same weather API with its timeout fixed: every call answers."""

    def get_weather(city: str) -> dict[str, Any]:
        time.sleep(0.02)
        return {"city": city, "temperature_c": 14, "conditions": "light rain"}

    return get_weather


def with_retry(run: Callable[[], Any], attempts: int) -> Any:
    for attempt in range(1, attempts + 1):
        try:
            return run()
        except Exception:
            if attempt >= attempts:
                raise
    raise AssertionError("unreachable")


def run_agent(
    at: AgentTrace, client: Any, question: str = QUESTION, weather_api: WeatherApi | None = None
) -> dict[str, str]:
    """Runs the agent once; returns its trace ID and answer."""
    chat = wrap_openai(client, agent_trace=at)
    get_weather = at.wrap(weather_api or create_weather_api(), name="get_weather", kind="tool")

    with at.trace("weather-agent", input={"question": question}) as span:
        messages: list[dict[str, Any]] = [
            {"role": "system", "content": "Answer weather questions. Use get_weather for current conditions."},
            {"role": "user", "content": question},
        ]
        first = chat.chat.completions.create(model=MODEL, messages=messages, tools=[WEATHER_TOOL])
        reply = first.choices[0].message
        if not reply.tool_calls:
            raise RuntimeError("The model answered without asking for the weather")
        call = reply.tool_calls[0]
        city = json.loads(call.function.arguments)["city"]
        weather = with_retry(lambda: get_weather(city), 2)

        messages.append(reply.model_dump(exclude_none=True))
        messages.append({"role": "tool", "tool_call_id": call.id, "content": json.dumps(weather)})
        second = chat.chat.completions.create(model=MODEL, messages=messages, tools=[WEATHER_TOOL])
        answer = second.choices[0].message.content or ""

        span.set_output({"answer": answer})
        return {"trace_id": span.trace_id, "answer": answer}


# -- the scripted fake model -----------------------------------------------------


def http_library() -> Any:
    """The HTTP library the installed openai package is built on: httpx2 from openai 3, httpx before."""
    base = importlib.import_module("openai._base_client")
    return getattr(base, "httpx2", None) or base.httpx


class FakeOpenAI:
    """Answers chat completions without a network: it asks for get_weather first, then answers from
    its result. Counts the requests it gets."""

    def __init__(self) -> None:
        self.requests = 0
        self.http = http_library()

    def _handle(self, request: Any) -> Any:
        self.requests += 1
        body = json.loads(request.content)
        tool_result = next((m for m in reversed(body["messages"]) if m.get("role") == "tool"), None)
        if tool_result is None:
            question = next((m["content"] for m in body["messages"] if m.get("role") == "user"), "")
            found = re.search(r"\bin ([A-Z][a-zA-Z]+)", question or "")
            city = found.group(1) if found else "Oslo"
            message: dict[str, Any] = {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {
                        "id": f"call_{self.requests}",
                        "type": "function",
                        "function": {"name": "get_weather", "arguments": json.dumps({"city": city})},
                    }
                ],
            }
            finish, usage = "tool_calls", FAKE_USAGE[0]
        else:
            weather = json.loads(tool_result["content"])
            umbrella = "yes, take an umbrella" if "rain" in weather["conditions"] else "no umbrella needed"
            message = {
                "role": "assistant",
                "content": f"It's {weather['temperature_c']}°C with {weather['conditions']} "
                f"in {weather['city']}, so {umbrella}.",
            }
            finish, usage = "stop", FAKE_USAGE[1]
        time.sleep(0.03)
        return self.http.Response(
            200,
            json={
                "id": f"chatcmpl-fake-{self.requests}",
                "object": "chat.completion",
                "created": int(time.time()),
                "model": FAKE_MODEL_VERSION,
                "choices": [{"index": 0, "message": message, "finish_reason": finish, "logprobs": None}],
                "usage": {**usage, "total_tokens": usage["prompt_tokens"] + usage["completion_tokens"]},
            },
        )

    def client(self) -> openai.OpenAI:
        return openai.OpenAI(
            api_key="sk-fake",
            base_url="http://fake-openai.invalid/v1",
            max_retries=0,
            http_client=self.http.Client(transport=self.http.MockTransport(self._handle)),
        )
