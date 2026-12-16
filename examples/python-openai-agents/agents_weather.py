"""An OpenAI Agents SDK agent traced with the Reincarn8 Python SDK: the twin of examples/python-weather-agent.

agent -> llm (asks for get_weather) -> tool (times out) -> llm (asks again) -> tool (succeeds) -> llm (answers).

The Agents SDK runs the loop: Runner.run calls the model, runs the tool it asks for, and calls the model again. A tool
that raises does not stop the run: @function_tool hands the model an error message instead, and the model asks again.
Reincarn8 sees every step: the run through r8.trace, each model call through a wrap_openai-wrapped AsyncOpenAI, the
tool through r8.wrap. The tool is kind "tool", so a replay serves it from the recording before the replay point and
never repeats it by accident.

The model is a scripted fake: a real openai.AsyncOpenAI client whose Responses API requests are answered here, so the
example needs no network and no OpenAI API key.
"""

from __future__ import annotations

import importlib
import json
import re
import time
from collections.abc import Callable
from typing import Any

import openai
from agents import (
    Agent,
    OpenAIResponsesModel,
    Runner,
    function_tool,
    set_tracing_disabled,
)

from reincarn8 import Reincarn8, wrap_openai

MODEL = "gpt-4.1-mini"
QUESTION = "Do I need an umbrella in Oslo today?"
#: Token counts the fake reports for each request, in order; the last repeats.
FAKE_USAGE = (
    {"input_tokens": 180, "output_tokens": 17, "cached_tokens": 0},
    {"input_tokens": 215, "output_tokens": 17, "cached_tokens": 128},
    {"input_tokens": 262, "output_tokens": 24, "cached_tokens": 128},
)
#: What @function_tool tells the model when a tool raises (the Agents SDK's default_tool_error_function).
TOOL_ERROR = "An error occurred while running the tool."

# The Agents SDK's own tracing sends its traces to OpenAI's platform, which needs an OpenAI key. Reincarn8 does not
# use it; it stays off here, so the example sends nothing to OpenAI.
set_tracing_disabled(True)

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


def build_agent(r8: Reincarn8, client: openai.AsyncOpenAI, weather_api: WeatherApi | None = None) -> Agent:
    """The Agents SDK agent, traced: its model through wrap_openai, its tool through r8.wrap."""
    api = weather_api or create_weather_api()

    # @function_tool reads the name, signature and docstring through r8.wrap, so r8.wrap goes underneath.
    @function_tool
    @r8.wrap(kind="tool")
    def get_weather(city: str) -> str:
        """The current weather in a city."""
        # JSON text: the model reads text, and the Agents SDK would pass it a dict as its Python repr.
        return json.dumps(api(city))

    model = OpenAIResponsesModel(model=MODEL, openai_client=wrap_openai(client, reincarn8=r8))
    return Agent(
        name="weather-agent",
        instructions="Answer weather questions. Use get_weather for current conditions.",
        tools=[get_weather],
        model=model,
    )


async def run_agent(
    r8: Reincarn8, client: openai.AsyncOpenAI, question: str = QUESTION, weather_api: WeatherApi | None = None
) -> dict[str, str]:
    """Runs the agent once; returns its trace ID and answer."""
    agent = build_agent(r8, client, weather_api)
    with r8.trace("weather-agent", input={"question": question}) as span:
        result = await Runner.run(agent, question)
        answer = str(result.final_output)
        span.set_output({"answer": answer})
        return {"trace_id": span.trace_id, "answer": answer}


# -- the scripted fake model -----------------------------------------------------------------------------------------


def http_library() -> Any:
    """The HTTP library the installed openai package is built on: httpx2 from openai 3, httpx before."""
    base = importlib.import_module("openai._base_client")
    return getattr(base, "httpx2", None) or base.httpx


class FakeOpenAI:
    """Answers Responses API requests without a network. It asks for get_weather; asks again when the tool reported
    an error; and answers from the weather once it has it. Counts the requests it gets."""

    def __init__(self) -> None:
        self.requests = 0
        self.http = http_library()

    def _reply(self, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        outputs = [item for item in items if item.get("type") == "function_call_output"]
        last = outputs[-1]["output"] if outputs else None
        if last is None or str(last).startswith(TOOL_ERROR):
            question = next((item["content"] for item in items if item.get("role") == "user"), "")
            found = re.search(r"\bin ([A-Z][a-zA-Z]+)", question if isinstance(question, str) else "")
            arguments = json.dumps({"city": found.group(1) if found else "Oslo"})
            call = len(outputs) + 1
            return [{"type": "function_call", "id": f"fc_{call}", "call_id": f"call_{call}", "name": "get_weather",
                     "arguments": arguments, "status": "completed"}]
        weather = json.loads(last)
        umbrella = "yes, take an umbrella" if "rain" in weather["conditions"] else "no umbrella needed"
        text = (f"It's {weather['temperature_c']}°C with {weather['conditions']} in {weather['city']}, "
                f"so {umbrella}.")
        return [{"type": "message", "id": "msg_answer", "status": "completed", "role": "assistant",
                 "content": [{"type": "output_text", "text": text, "annotations": []}]}]

    def _handle(self, request: Any) -> Any:
        self.requests += 1
        body = json.loads(request.content)
        items = body["input"] if isinstance(body["input"], list) else [{"role": "user", "content": body["input"]}]
        usage = FAKE_USAGE[min(len([i for i in items if i.get("type") == "function_call_output"]), 2)]
        time.sleep(0.03)
        return self.http.Response(200, json={
            "id": f"resp_fake_{self.requests}",
            "object": "response",
            "created_at": int(time.time()),
            "status": "completed",
            "model": f"{MODEL}-2025-04-14",
            "output": self._reply(items),
            "usage": {
                "input_tokens": usage["input_tokens"],
                "output_tokens": usage["output_tokens"],
                "total_tokens": usage["input_tokens"] + usage["output_tokens"],
                "input_tokens_details": {"cached_tokens": usage["cached_tokens"]},
                "output_tokens_details": {"reasoning_tokens": 0},
            },
            "error": None,
            "incomplete_details": None,
            "parallel_tool_calls": True,
            "tool_choice": "auto",
            "tools": [],
        })

    def client(self) -> openai.AsyncOpenAI:
        return openai.AsyncOpenAI(
            api_key="sk-fake",
            base_url="http://fake-openai.invalid/v1",
            max_retries=0,
            http_client=self.http.AsyncClient(transport=self.http.MockTransport(self._handle)),
        )
