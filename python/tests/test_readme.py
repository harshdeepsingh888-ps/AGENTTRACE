"""Every Python code block in python/README.md runs, as written, in a test.

Each block is taken from the README and run with:
- AgentTrace sending to a capture transport;
- openai.OpenAI and anthropic.Anthropic answering over mock HTTP transports (no network, no keys);
- any names the block assumes (an `at`, an `agent`, a trace ID) set up first.

A block added to the README without a test here fails test_every_python_block_has_a_test.
"""

from __future__ import annotations

import ast
import asyncio
import importlib
import json
import re
from collections.abc import Callable
from pathlib import Path
from typing import Any

import anthropic
import openai
import pytest

import agenttrace
from agenttrace import AgentTrace
from agenttrace.testing import CassetteRunner, cassette_path_for
from helpers import FakeTransport, spans_by_name

README = Path(__file__).resolve().parents[1] / "README.md"
#: The real classes: the fixture replaces the module attributes with the fakes below.
OPENAI = openai.OpenAI
ANTHROPIC = anthropic.Anthropic
ASYNC_OPENAI = openai.AsyncOpenAI


def http_library(sdk: str) -> Any:
    """The HTTP library an SDK is built on: httpx2 in current releases, httpx before."""
    base = importlib.import_module(f"{sdk}._base_client")
    return getattr(base, "httpx2", None) or base.httpx
ANSWER = "Yes: light rain in Oslo, take an umbrella."


def python_blocks() -> dict[str, list[str]]:
    """The README's python code blocks, by the heading of the section they are in."""
    blocks: dict[str, list[str]] = {}
    heading = ""
    lines = iter(README.read_text(encoding="utf-8").splitlines())
    for line in lines:
        if line.startswith("## "):
            heading = line[3:].strip()
        elif line.strip() == "```python":
            body = []
            for inner in lines:
                if inner.strip() == "```":
                    break
                body.append(inner)
            blocks.setdefault(heading, []).append("\n".join(body) + "\n")
    return blocks


def run_block(code: str, namespace: dict[str, Any]) -> dict[str, Any]:
    """Runs a block as a module would; a block with a top-level await runs in an event loop."""
    compiled = compile(code, str(README), "exec", flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
    result = eval(compiled, namespace)  # the README's own code
    if asyncio.iscoroutine(result):
        asyncio.run(result)
    return namespace


# -- fakes ---------------------------------------------------------------------


def mock_client(sdk: str, handler: Callable[[Any], Any]) -> Any:
    http = http_library(sdk)
    return http.Client(transport=http.MockTransport(handler))


class FakeProviders:
    """openai.OpenAI and anthropic.Anthropic over mock transports; counts the requests."""

    def __init__(self) -> None:
        self.requests: list[tuple[str, dict[str, Any]]] = []

    def _openai(self, request: Any) -> Any:
        body = json.loads(request.content)
        self.requests.append(("openai", body))
        return http_library("openai").Response(200, json={
            "id": f"chatcmpl-{len(self.requests)}",
            "object": "chat.completion",
            "created": 1767225600,
            "model": "gpt-4o-mini-2024-07-18",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": ANSWER},
                         "finish_reason": "stop", "logprobs": None}],
            "usage": {"prompt_tokens": 20, "completion_tokens": 9, "total_tokens": 29},
        })

    def _anthropic(self, request: Any) -> Any:
        body = json.loads(request.content)
        self.requests.append(("anthropic", body))
        return http_library("anthropic").Response(200, json={
            "id": f"msg_{len(self.requests)}",
            "type": "message",
            "role": "assistant",
            "model": "claude-sonnet-4-5",
            "content": [{"type": "text", "text": ANSWER}],
            "stop_reason": "end_turn",
            "stop_sequence": None,
            "usage": {"input_tokens": 12, "output_tokens": 9},
        })

    def openai(self, *_args: Any, **_kwargs: Any) -> Any:
        return OPENAI(
            api_key="sk-fake", base_url="http://fake-openai.invalid/v1", max_retries=0,
            http_client=mock_client("openai", self._openai),
        )

    def anthropic(self, *_args: Any, **_kwargs: Any) -> Any:
        return ANTHROPIC(
            api_key="sk-ant-fake", base_url="http://fake-anthropic.invalid", max_retries=0,
            http_client=mock_client("anthropic", self._anthropic),
        )


class Env:
    def __init__(self) -> None:
        self.transport = FakeTransport()
        self.providers = FakeProviders()
        #: Cassettes the fake server returns, by trace ID.
        self.cassettes: dict[str, dict[str, Any]] = {}

    def fetch(self, url: str, _headers: dict[str, str]) -> tuple[int, str]:
        found = re.search(r"/v1/traces/([0-9a-f]{32})/cassette$", url)
        cassette = self.cassettes.get(found.group(1)) if found else None
        return (200, json.dumps(cassette)) if cassette else (404, '{"error":"not found"}')

    def agent_trace(self, **options: Any) -> AgentTrace:
        """AgentTrace, sending to the capture transport whatever the block passes."""
        defaults: dict[str, Any] = {
            "api_key": "at_test",
            "base_url": "http://agenttrace.test",
            "transport": self.transport,
            "flush_interval": 3600,
            "logger": lambda _problem: None,
            "_deps": {"sleep": lambda _s: None, "cassette_fetch": self.fetch},
        }
        return AgentTrace(**{**defaults, **options})


@pytest.fixture
def env(monkeypatch: pytest.MonkeyPatch) -> Env:
    env = Env()
    monkeypatch.setattr(agenttrace, "AgentTrace", env.agent_trace)
    monkeypatch.setattr(openai, "OpenAI", env.providers.openai)
    monkeypatch.setattr(anthropic, "Anthropic", env.providers.anthropic)
    return env


def weather_agent(at: AgentTrace, providers: FakeProviders) -> Callable[[str], str]:
    """The agent the later blocks assume: a tool, then a model call."""
    from agenttrace import wrap_openai

    client = wrap_openai(providers.openai(), agent_trace=at)

    @at.span(kind="tool")
    def get_weather(city: str) -> dict[str, Any]:
        return {"city": city, "temperature_c": 14}

    @at.trace("weather-agent")
    def agent(question: str) -> str:
        weather = get_weather("Oslo")
        reply = client.chat.completions.create(
            model="gpt-4o-mini", messages=[{"role": "user", "content": f"{question} {weather}"}]
        )
        return reply.choices[0].message.content

    return agent


# -- the blocks ------------------------------------------------------------------


def check_quick_start(code: str, env: Env) -> None:
    namespace = run_block(code, {})
    names = spans_by_name(env.transport)
    assert set(names) == {"weather-agent", "get_weather", "chat gpt-4o-mini"}
    assert names["get_weather"]["kind"] == "tool"
    assert names["get_weather"]["output"] == {"city": "Oslo", "temperature_c": 14}
    assert names["chat gpt-4o-mini"]["parentSpanId"] == names["weather-agent"]["spanId"]
    assert names["weather-agent"]["output"] == ANSWER
    assert namespace["agent"]("again") == ANSWER


def check_spans(code: str, env: Env) -> None:
    at = env.agent_trace()
    fetched = []
    namespace = run_block(code, {
        "at": at, "q": "Is it raining?", "results": ["doc 1"],
        "requests_get": lambda url: fetched.append(url) or "page",
    })
    asyncio.run(namespace["run"]("Is it raining?"))
    namespace["send_email"]("a@example.com", "hi")
    assert namespace["fetch"]("https://example.com") == "page"
    assert at.flush(5)
    names = spans_by_name(env.transport)
    assert names["answer"]["input"] == {"question": "Is it raining?"}
    assert names["answer"]["model"] == "gpt-4o-mini" and names["answer"]["provider"] == "openai"
    assert (names["answer"]["inputTokens"], names["answer"]["outputTokens"]) == (120, 40)
    assert names["answer"]["attributes"]["user.tier"] == "pro"
    assert names["search"]["kind"] == "retrieval" and names["search"]["output"] == ["doc 1"]
    assert names["search"]["parentSpanId"] == names["answer"]["spanId"]
    assert names["run"]["kind"] == "agent" and names["run"]["input"] == ["Is it raining?"]
    assert names["send_email"]["kind"] == "tool" and names["send_email"]["input"] == ["a@example.com", "hi"]
    assert names["fetch"]["kind"] == "tool" and fetched == ["https://example.com"]


def check_llm_wrappers(code: str, env: Env) -> None:
    at = env.agent_trace()
    namespace = run_block(code, {"at": at})
    with at.trace("calls"):
        chat = namespace["openai_client"].chat.completions.create(
            model="gpt-4o-mini", messages=[{"role": "user", "content": "Umbrella?"}]
        )
        message = namespace["anthropic_client"].messages.create(
            model="claude-sonnet-4-5", max_tokens=64, messages=[{"role": "user", "content": "Umbrella?"}]
        )
    assert chat.choices[0].message.content == ANSWER
    assert message.content[0].text == ANSWER
    assert at.flush(5)
    llm = [span for span in env.transport.spans if span["kind"] == "llm"]
    assert [span["provider"] for span in llm] == ["openai", "anthropic"]
    assert [span["model"] for span in llm] == ["gpt-4o-mini-2024-07-18", "claude-sonnet-4-5"]


def check_replay(code: str, env: Env) -> None:
    at = env.agent_trace()
    agent = weather_agent(at, env.providers)
    recorded = at.record(lambda: agent("Umbrella?"))
    env.cassettes[recorded.trace_id] = recorded.cassette
    llm_span = next(span for span in recorded.cassette["spans"] if span["kind"] == "llm")
    before = len(env.providers.requests)

    async def async_agent() -> str:
        return agent("Umbrella?")

    namespace = run_block(code, {
        "at": at, "agent": lambda: agent("Umbrella?"), "async_agent": async_agent,
        "trace_id": recorded.trace_id, "span_id": llm_span["spanId"],
        "cassette_dict": json.loads(json.dumps(recorded.cassette)),
    })
    result = namespace["result"]
    assert result.outcome.unwrap() == ANSWER and result.divergences == []
    # The last line replayed the cassette in full: nothing reached the model.
    assert result.calls == {"cached": 2, "live": 1, "blocked": 0}
    # Of the three replays, only the one from the model call called the model.
    assert len(env.providers.requests) == before + 1


def check_record_and_cassette_tests(
    code: str, env: Env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    at = env.agent_trace()
    agent = weather_agent(at, env.providers)
    namespace = run_block(code, {"at": at, "agent": agent})
    monkeypatch.chdir(tmp_path)
    runner = CassetteRunner(cassette_path_for(tmp_path / "tests" / "test_x.py", "test_with_fixture"), "fixture")

    # The first run records the cassettes, the second replays them without the model.
    monkeypatch.setenv("AGENTTRACE_RECORD", "missing")
    namespace["test_weather_agent"]()
    namespace["test_with_fixture"](runner)
    assert (tmp_path / "tests" / "cassettes" / "weather.json").is_file()
    assert (tmp_path / "tests" / "cassettes" / "test_with_fixture.json").is_file()
    requests = len(env.providers.requests)
    monkeypatch.setenv("AGENTTRACE_RECORD", "none")
    namespace["test_weather_agent"]()
    namespace["test_with_fixture"](runner)
    assert len(env.providers.requests) == requests


def check_openai_agents_sdk(code: str, env: Env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    agents = pytest.importorskip("agents")
    from agents.models import _openai_shared

    from llm_helpers import response_object

    replies = [
        {**response_object(), "id": "resp_1", "output": [
            {"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "get_weather",
             "arguments": '{"city":"Oslo"}', "status": "completed"}]},
        {**response_object(ANSWER), "id": "resp_2"},
    ]
    requests: list[dict[str, Any]] = []

    def handler(request: Any) -> Any:
        requests.append(json.loads(request.content))
        return http_library("openai").Response(200, json=replies[len(requests) - 1])

    def async_openai(*_args: Any, **_kwargs: Any) -> Any:
        http = http_library("openai")
        return ASYNC_OPENAI(
            api_key="sk-fake", base_url="http://fake-openai.invalid/v1", max_retries=0,
            http_client=http.AsyncClient(transport=http.MockTransport(handler)),
        )

    monkeypatch.setattr(openai, "AsyncOpenAI", async_openai)
    monkeypatch.setattr(_openai_shared, "_default_openai_client", None)
    agents.set_tracing_disabled(True)  # the Agents SDK's own tracing would send to OpenAI
    try:
        at = env.agent_trace()
        namespace = run_block(code, {"at": at})
    finally:
        agents.set_tracing_disabled(False)
    assert namespace["answer"] == ANSWER
    assert at.flush(5)
    spans = sorted(env.transport.spans, key=lambda span: (span["startTime"], span.get("sequence") or 0))
    assert [(span["kind"], span["name"]) for span in spans] == [
        ("agent", "ask"), ("llm", "chat gpt-4.1"), ("tool", "get_weather"), ("llm", "chat gpt-4.1"),
    ]
    assert spans[2]["output"] == "14°C, light rain"
    assert len(requests) == 2


#: Which test covers which section's python blocks; listed in the PR.
COVERAGE: dict[str, Callable[..., None]] = {
    "Quick start": check_quick_start,
    "Spans": check_spans,
    "LLM wrappers": check_llm_wrappers,
    "Replay": check_replay,
    "Record and cassette tests": check_record_and_cassette_tests,
    "OpenAI Agents SDK": check_openai_agents_sdk,
}


def test_every_python_block_has_a_test() -> None:
    blocks = python_blocks()
    assert set(blocks) == set(COVERAGE), "a python block in python/README.md has no test in test_readme.py"
    assert all(len(found) == 1 for found in blocks.values()), {k: len(v) for k, v in blocks.items()}


@pytest.mark.parametrize("section", list(COVERAGE))
def test_readme_block(section: str, env: Env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    (code,) = python_blocks()[section]
    check = COVERAGE[section]
    if check in (check_record_and_cassette_tests, check_openai_agents_sdk):
        check(code, env, tmp_path, monkeypatch)
    else:
        check(code, env)
