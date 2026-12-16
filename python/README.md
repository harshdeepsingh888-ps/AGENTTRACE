# reincarn8 (Python)

The Python SDK for [Reincarn8](https://github.com/harshdeepsingh888-ps/reincarn8), a **replay-first debugger for
AI agents**. It records your agent's steps as spans, wraps OpenAI and Anthropic clients, and replays a recorded run
from any step, without paying again for the steps before it.

- Python 3.10 or later, zero runtime dependencies.
- The same wire format, reserved attributes and replay semantics as the TypeScript SDK
  (`packages/sdk`), down to the bytes of canonical JSON and its hashes.
- Nothing the SDK does raises into your code: problems are logged once per kind (logger `reincarn8`).

## Install

The SDK is not on PyPI yet. Install it from this repository:

```bash
pip install "git+https://github.com/harshdeepsingh888-ps/reincarn8#subdirectory=python"
```

From a clone, install it in editable mode instead: `pip install -e python` from the repository root.

## Quick start

This needs a running server and its API key (see the
[main README](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/README.md#60-second-quickstart)), the
`openai` package (`pip install openai`) and an OpenAI API key in `OPENAI_API_KEY`.

```python
from reincarn8 import Reincarn8, wrap_openai
from openai import OpenAI

r8 = Reincarn8()  # reads REINCARN8_API_KEY and REINCARN8_BASE_URL (default http://127.0.0.1:4000)
client = wrap_openai(OpenAI(), reincarn8=r8)

@r8.span(kind="tool")
def get_weather(city: str) -> dict:
    return {"city": city, "temperature_c": 14}

@r8.trace("weather-agent")
def agent(question: str) -> str:
    weather = get_weather("Oslo")
    reply = client.chat.completions.create(
        model="gpt-4o-mini", messages=[{"role": "user", "content": f"{question} {weather}"}]
    )
    return reply.choices[0].message.content

agent("Do I need an umbrella?")
r8.flush()
```

Without an API key, or with `enabled=False`, the SDK records nothing and only runs your code.

On Windows, write `127.0.0.1` rather than `localhost` in `REINCARN8_BASE_URL` when the server runs on your machine. It
listens on IPv4 only by default, in Docker or from source, and Python tries `localhost` as `::1` first, which adds about 2 seconds to every request.

## Spans

`r8.trace()` starts a new trace and `r8.span()` a child of the active span. `r8.wrap()` traces a function. Each one
works as a context manager or as a decorator, on sync and async functions:

```python
with r8.trace("answer", input={"question": q}) as span:
    with r8.span("search", kind="retrieval", input=q) as search:
        search.set_output(results)
    span.set_usage(input_tokens=120, output_tokens=40, cost_usd=0.0004)
    span.set_model("gpt-4o-mini", "openai")
    span.set_attributes({"user.tier": "pro"})

@r8.trace                      # the function's name; input: its arguments; output: its return value
async def run(question): ...

@r8.span(kind="tool")          # kinds: agent, llm, tool, retrieval, function
def send_email(to, body): ...

fetch = r8.wrap(requests_get, name="fetch", kind="tool")
```

- **Context:** the active span lives in a `contextvars.ContextVar`, so it follows `await` and asyncio tasks. A new
  thread starts with no active span.
- **Inputs and outputs:**
  - a decorated function's input is its positional arguments, then its keyword arguments as one object;
  - its output is the return value, unless `span.set_output()` chose another (recorded as
    `reincarn8.output.source = "set_output"`);
  - inside a decorated function, `r8.current_span()` gives the span handle.
- **Exporting:**
  - spans are sent from a background thread in batches, gzipped above 16 KiB;
  - retries back off and honour `Retry-After`; a 401 stops sending, and a 413 splits the batch;
  - `r8.flush(timeout)` and `r8.shutdown(timeout)` wait for delivery, and an exit handler flushes for up to 5 s.

Options: `api_key`, `base_url`, `enabled`, `capture_content` (False: no inputs or outputs), `max_payload_bytes`
(default 1 MiB per field; larger values become a truncation marker carrying the whole value's SHA-256),
`max_queue_size`, `max_batch_size`, `max_batch_bytes`, `flush_interval` (seconds), `logger`, `transport`.

## LLM wrappers

```python
from anthropic import Anthropic
from openai import OpenAI

from reincarn8 import wrap_anthropic, wrap_openai

openai_client = wrap_openai(OpenAI(), reincarn8=r8)           # chat.completions.create, responses.create
anthropic_client = wrap_anthropic(Anthropic(), reincarn8=r8)  # messages.create, beta.messages.create
```

- **What is recorded:** each call is an `llm` span with the request as its input, and the reply as its output
  (messages, tool calls, content blocks). The input leaves out how the call was sent (`extra_headers`, `extra_query`,
  `timeout`), as the TypeScript SDK does; `extra_body`, which the model receives, stays. It also carries:
  - the model and token usage. `inputTokens` is every prompt token, cached ones included;
  - the response ID;
  - the finish reasons;
  - the cached part of the prompt, as the attributes in the table below, when the response reports it (0 included).
- **What you get back:** sync and async clients both work, streaming included. The objects returned are the
  provider's own, so a stream is still an `openai.Stream`, observed as you iterate it. Closing a stream early
  marks the span `reincarn8.stream.incomplete`.
- **Raw responses:** a call made through `with_raw_response` or `with_streaming_response` is recorded from the value
  its `parse()` returns, so it gets the same span as a plain call; a raw response never parsed sends no span. Served in
  a replay, such a call returns a stand-in whose `parse()` gives the served value, with no request ID and no headers.
- **Recorded Anthropic streams** keep each tool block's input JSON text exactly as the model streamed it (spacing,
  `1.0`, key order), under the reserved key `reincarn8.input_json` on the recorded block, as the TypeScript SDK does.
  A replayed stream sends that text again when it still parses to the block's `input`, and the key never reaches
  your code.

| Attribute | OpenAI | Anthropic |
| --- | --- | --- |
| `gen_ai.usage.cache_read.input_tokens` | `usage.prompt_tokens_details.cached_tokens` (Chat Completions, including a stream's final usage chunk) or `usage.input_tokens_details.cached_tokens` (Responses) | `usage.cache_read_input_tokens` |
| `gen_ai.usage.cache_creation.input_tokens` | `usage.prompt_tokens_details.cache_write_tokens` (Chat Completions, including a stream's final usage chunk) or `usage.input_tokens_details.cache_write_tokens` (Responses) | `usage.cache_creation_input_tokens` |

For Anthropic, `inputTokens` is `input_tokens` plus both cache counts; OpenAI's input count already includes its cached
tokens. So that a cost can use the rate the call was actually billed at, the span also keeps what the response says
about how it was served, each only when reported (0 included):

| Attribute | OpenAI | Anthropic |
| --- | --- | --- |
| `anthropic.usage.cache_creation.ephemeral_5m_input_tokens` | Not reported by OpenAI | `usage.cache_creation.ephemeral_5m_input_tokens` |
| `anthropic.usage.cache_creation.ephemeral_1h_input_tokens` | Not reported by OpenAI | `usage.cache_creation.ephemeral_1h_input_tokens` |
| `openai.usage.cache_creation.ttl_30m_input_tokens` | `usage.input_tokens_details.cache_write_tokens_details.ttl_30m_tokens` (Responses) | Not reported by Anthropic |
| `openai.usage.cache_creation.ttl_12h_input_tokens` | `usage.input_tokens_details.cache_write_tokens_details.ttl_12h_tokens` (Responses) | Not reported by Anthropic |
| `reincarn8.llm.service_tier` | `service_tier` of the response (for a stream, the last chunk that has it), verbatim: `"priority"` and `"fast"` are both OpenAI's Fast tier; `"auto"` is never recorded | `usage.service_tier` |
| `reincarn8.llm.speed` | Not reported by OpenAI | `usage.speed` |

For an Anthropic stream these are read from `message_start` and updated by `message_delta`; a field a later event
leaves out or sends as `None` keeps its earlier value, as does each key inside `cache_creation`. A call served in a
replay hands back these counts and details where the response had them, but its own span records no tokens and none of
these attributes: nothing was spent.

## Replay

```python
result = r8.replay(agent, source_trace_id=trace_id)   # full replay: every llm/tool/retrieval call served
result = r8.replay(agent, source_trace_id=trace_id, from_span_id=span_id, live_tools=["send_email"])
result = await r8.areplay(async_agent, cassette=cassette_dict)  # in async code; the cassette as a dict
```

`r8.replay(fn, …)` runs `fn()` again, with the recorded trace standing in for every step before `from_span_id`:

- **Before the point:** `llm`, `tool` and `retrieval` calls return (or raise) what they did in the recording without
  running. `agent` and `function` spans run again.
- **The point, and what comes after it:** run live. A tool whose input changed is refused with `ReplayBlockedError`
  unless it is listed in `live_tools` (or `live_tools="all"`), so a replay never repeats a side effect by accident.
- **`from_span_id=None`:** a full replay, which calls no provider at all.
- **Matching:** each call is matched to a recorded span with the same kind and name under the same parent. The
  first one with an equal input (SHA-256 of canonical JSON) wins, in sequence order.
- **Divergences:** each one carries `region` = `"before"`, `"point"` or `"after"`. Before the point, a divergence
  raises `ReplayDivergenceError` at the call; pass `on_divergence="live"` to let it run live instead.

`ReplayResult` holds `outcome` (what `fn` returned or raised), `divergences`, `calls`
(`{"cached", "live", "blocked"}`), `steps`, `inputs_verified` and `reached_replay_point`.
`r8.replay` itself raises only `ReplaySetupError`, before `fn` runs.

- **Served LLM calls** come back in the provider's own types: a `ChatCompletion`, a `Response` with `output_text`, an
  Anthropic `Message`. A served stream yields the provider's chunk or event types.
- **A call that failed in the recording** raises a `RecordedCallError` subclass named after the recorded error type.
- **A `with` block** cannot be skipped, so it is never served from the recording. Put calls you want served in
  decorated functions or LLM wrappers.

## Record and cassette tests

`r8.record(fn)` runs `fn()` and keeps the trace it starts as a cassette, with or without a server. It returns
`RecordResult(cassette, trace_id, outcome)`.

```python
from reincarn8.testing import cassette_test

def test_weather_agent():
    run = cassette_test(lambda: agent("Umbrella?"), "tests/cassettes/weather.json", reincarn8=r8)
    assert "umbrella" in run.value.lower()

def test_with_fixture(reincarn8_cassette):        # cassette: tests/cassettes/test_with_fixture.json
    assert reincarn8_cassette(lambda: agent("Umbrella?")).value
```

`REINCARN8_RECORD` picks the mode:

| Mode | Behaviour |
| --- | --- |
| `none` | The default. Replay; a missing cassette fails the test |
| `missing` | Record when the cassette does not exist yet, otherwise replay |
| `all` | Always record, overwriting the cassette |

- **A replay calls no provider.** Every recorded llm, tool and retrieval call is served, and any divergence fails
  the test with `CassetteMismatch`.
- **Reports:** with `REINCARN8_REPORT_DIR` set, each run writes a JSON report there.
- **Async:** use `acassette_test`, or `await reincarn8_cassette.arun(fn)`.

## OpenAI Agents SDK

An [OpenAI Agents SDK](https://openai.github.io/openai-agents-python/) agent is traced through its OpenAI client and
its tools. Give the Agents SDK a wrapped `AsyncOpenAI`, and put `r8.wrap` under `@function_tool`, which reads the
function's signature and docstring through it:

```python
from agents import Agent, Runner, function_tool, set_default_openai_client
from openai import AsyncOpenAI

from reincarn8 import wrap_openai

set_default_openai_client(wrap_openai(AsyncOpenAI(), reincarn8=r8))  # or a model's openai_client=


@function_tool
@r8.wrap(kind="tool")
def get_weather(city: str) -> str:
    """The current weather in a city."""
    return "14°C, light rain"


agent = Agent(name="weather", instructions="Answer briefly.", tools=[get_weather], model="gpt-4.1")


@r8.trace
async def ask(question: str) -> str:
    return (await Runner.run(agent, question)).final_output


answer = await ask("Umbrella in Oslo?")
```

- **What you get:** one `llm` span per model call (the Responses API, `Runner.run` and `Runner.run_streamed`, with
  tool calls, tokens and the cache counts), and a `tool` span per tool call. `r8.replay`, `r8.record` and
  `acassette_test` work on the run as on any other: replayed from a tool call, the model calls before it are
  served, and a cassette test of the run calls no model.
- **The Agents SDK's own tracing** is separate, and on by default: it sends its traces to OpenAI's platform. Reincarn8
  neither needs nor changes it; turn it off with `set_tracing_disabled(True)` if you do not want it.
- **Upgrading openai-agents** keeps your recordings: the `User-Agent` it sends with its version is a header, and
  headers are not recorded. A change in what it sends the model (its instructions, tool schemas or request fields)
  still makes the model calls replay with `input_mismatch`; record the cassettes again then.
- **Not covered:** the Agents SDK's `OpenAIChatCompletionsModel` goes through `chat.completions.create`, which is
  traced, but only the Responses API is tested here. The Responses WebSocket transport and the Realtime and voice
  pipelines make no call the wrapper sees. Hosted tools (web search, file search) run inside the model call: they show
  in its `llm` span's output, not as `tool` spans.

## Command line

`python -m reincarn8` downloads a recorded trace as a cassette file, and prints a cassette as a tree of spans. It
is the TypeScript CLI (`@reincarn8/cli`, the `reincarn8` command) in Python, with no dependencies: the same commands,
flags, output and exit codes.

```bash
python -m reincarn8 pull <traceId> [-o <file>]
python -m reincarn8 inspect <file>
python -m reincarn8 --help
```

- **`pull`** downloads `GET /v1/traces/<traceId>/cassette` with `REINCARN8_API_KEY` from `REINCARN8_BASE_URL`
  (default `http://127.0.0.1:4000`), and writes it to
  `.reincarn8/cassettes/<root span name>-<first 8 characters of the trace id>.cassette.json`, or to the file `-o`
  names. The file is pretty JSON with LF line endings, byte for byte what the TypeScript CLI writes, ready to commit
  and to replay with `cassette_test`.
- **`inspect`** prints the tree:

  ```text
  $ python -m reincarn8 inspect tests/cassettes/weather.cassette.json
  Trace 4bf92f3577b34da6a3ce929d0e0e4736  weather-agent  ok  4 spans  1500 ms
  `- agent  weather-agent  ok
     |- llm  chat (gpt-4o-mini)  ok  120 in / 30 out tokens
     |- tool  get_weather  error
     `- llm  chat (gpt-4o-mini)  ok  160 in / 20 out tokens
  ```

- **Exit codes:** `0` done; `1` the command failed, and the message says why (401: wrong key, 404: no such trace in
  the key's project, 409: the trace is incomplete or cannot be replayed, an unreachable server, a file that is not a
  cassette); `2` wrong arguments, or `REINCARN8_API_KEY` is not set.

## Example

[`examples/python-weather-agent`](https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/examples/python-weather-agent/README.md) mirrors `examples/basic-agent`.
`main.py` records a run in which the weather API times out once and is retried. `replay.py <trace_id>` then
replays it from the failed call with the API fixed, and prints the link to the diff. Its cassette test replays
offline with the pytest plugin. The model is a scripted fake, so it needs no network and no OpenAI key.

## Development

PowerShell:

```powershell
py -3.12 -m venv python/.venv
python/.venv/Scripts/python.exe -m pip install -e "python[dev]"
python/.venv/Scripts/python.exe -m pytest python/tests
python/.venv/Scripts/python.exe -m ruff check python
```

Linux and macOS:

```sh
python3 -m venv python/.venv && python/.venv/bin/python -m pip install -e "python[dev]"
python/.venv/bin/python -m pytest python/tests
```

- **The contract with TypeScript:**
  - `fixtures/contract/canonical.json` is generated by `npm run contract:fixture -w @reincarn8/sdk`, and the
    Python suite must reproduce every vector;
  - `fixtures/contract/python-spans.json` is checked by the server's span validation. Regenerate it with
    `REINCARN8_UPDATE_FIXTURES=1`.
- **The end-to-end test** (`tests/test_e2e.py`) runs when `TEST_DATABASE_URL` points at a database of its own. It
  migrates that database, starts the TypeScript server from this repository on port 4200
  (`REINCARN8_E2E_PORT`), records a run, then replays it from the server's cassette with no model requests. Run
  `npm ci` first.
