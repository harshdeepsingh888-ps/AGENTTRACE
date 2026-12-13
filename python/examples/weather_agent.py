"""A weather agent, traced and replayed: the Python counterpart of examples/basic-agent.

The agent asks the model, the model asks for get_weather, the weather API
times out once and is retried, then the model answers. Without OPENAI_API_KEY
the model is a fake that answers over a mock transport, so this runs offline.

    python examples/weather_agent.py

With AGENTTRACE_API_KEY (and AGENTTRACE_BASE_URL) set, the run is sent to the
server, downloaded back as a cassette and replayed from the second model call:
the first model call and the weather calls are served from the recording, the
rest runs again. Without a server, the run is recorded and replayed locally.
"""

from __future__ import annotations

import importlib
import json
import os
from collections.abc import Callable
from typing import Any

from agenttrace import AgentTrace, wrap_openai

MODEL = "gpt-4o-mini"
WEATHER_TOOL = {
    "type": "function",
    "function": {
        "name": "get_weather",
        "description": "Current weather for a city",
        "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]},
    },
}


class WeatherTimeoutError(Exception):
    pass


def make_weather_api(flaky: bool = True) -> Callable[[str], dict[str, Any]]:
    """A weather API; the flaky one times out on its first call."""
    calls = {"count": 0}

    def get_weather(city: str) -> dict[str, Any]:
        calls["count"] += 1
        if flaky and calls["count"] == 1:
            raise WeatherTimeoutError(f"weather API timed out for {city}")
        return {"city": city, "temperature_c": 14, "conditions": "light rain"}

    return get_weather


def with_retry(run: Callable[[], Any], attempts: int) -> Any:
    for attempt in range(1, attempts + 1):
        try:
            return run()
        except Exception:
            if attempt >= attempts:
                raise
    return None


def run_agent(
    at: AgentTrace,
    client: Any,
    question: str = "Do I need an umbrella in Oslo today?",
    weather_api: Callable[[str], dict[str, Any]] | None = None,
) -> dict[str, str]:
    openai = wrap_openai(client, agent_trace=at)
    get_weather = at.wrap(weather_api or make_weather_api(), name="get_weather", kind="tool")

    @at.trace("weather-agent", input={"question": question})
    def agent() -> dict[str, str]:
        messages: list[dict[str, Any]] = [
            {"role": "system", "content": "Answer weather questions. Use get_weather for current conditions."},
            {"role": "user", "content": question},
        ]
        first = openai.chat.completions.create(model=MODEL, messages=messages, tools=[WEATHER_TOOL])
        reply = first.choices[0].message
        if not reply.tool_calls:
            raise RuntimeError("The model answered without asking for the weather")
        call = reply.tool_calls[0]
        city = json.loads(call.function.arguments)["city"]
        weather = with_retry(lambda: get_weather(city), 2)
        messages.append(reply.model_dump(exclude_none=True))
        messages.append({"role": "tool", "tool_call_id": call.id, "content": json.dumps(weather)})
        second = openai.chat.completions.create(model=MODEL, messages=messages, tools=[WEATHER_TOOL])
        answer = second.choices[0].message.content or ""
        at.current_span().set_output({"answer": answer})
        return {"trace_id": at.current_span().trace_id, "answer": answer}

    return agent()


# -- a fake model, so the example runs offline ---------------------------------


class FakeOpenAI:
    """Answers chat completions over a mock HTTP transport; counts the requests it gets."""

    def __init__(self) -> None:
        base = importlib.import_module("openai._base_client")
        self.http = getattr(base, "httpx2", None) or base.httpx
        self.requests = 0

    def handle(self, request: Any) -> Any:
        self.requests += 1
        body = json.loads(request.content)
        asked = any(message.get("role") == "tool" for message in body["messages"])
        if asked:
            message = {"role": "assistant", "content": "Yes: light rain and 14 C in Oslo. Take an umbrella."}
            finish = "stop"
        else:
            message = {
                "role": "assistant",
                "content": None,
                "tool_calls": [{"id": "call_weather_1", "type": "function",
                                "function": {"name": "get_weather", "arguments": '{"city":"Oslo"}'}}],
            }
            finish = "tool_calls"
        return self.http.Response(200, json={
            "id": f"chatcmpl-fake-{self.requests}",
            "object": "chat.completion",
            "created": 1767225600,
            "model": "gpt-4o-mini-2024-07-18",
            "choices": [{"index": 0, "message": message, "finish_reason": finish, "logprobs": None}],
            "usage": {"prompt_tokens": 40, "completion_tokens": 12, "total_tokens": 52},
        })

    def client(self) -> Any:
        import openai

        transport = self.http.MockTransport(self.handle)
        return openai.OpenAI(
            api_key="sk-fake", base_url="http://fake-openai.local/v1", max_retries=0,
            http_client=self.http.Client(transport=transport),
        )


def make_client() -> Any:
    if os.environ.get("OPENAI_API_KEY"):
        import openai

        return openai.OpenAI()
    return FakeOpenAI().client()


def main() -> None:
    at = AgentTrace()
    recorded = at.record(lambda: run_agent(at, make_client()))
    result = recorded.outcome.unwrap()
    print(f"answer: {result['answer']}")
    print(f"trace:  {recorded.trace_id}")

    spans = recorded.cassette["spans"]
    second_call = [span for span in spans if span["kind"] == "llm"][1]["spanId"]
    offline = FakeOpenAI()
    replay_options: dict[str, Any] = {"from_span_id": second_call}
    if at.tracer.server() is not None and at.flush(10):
        replay_options["source_trace_id"] = recorded.trace_id
    else:
        replay_options["cassette"] = recorded.cassette
    replayed = at.replay(
        lambda: run_agent(at, offline.client(), weather_api=make_weather_api(flaky=False)), **replay_options
    )
    print(f"replay: {replayed.calls} divergences={len(replayed.divergences)} "
          f"model requests={offline.requests} answer={replayed.outcome.unwrap()['answer']!r}")
    at.shutdown(10)


if __name__ == "__main__":
    main()
