# OpenAI Agents SDK weather agent

The [OpenAI Agents SDK](https://openai.github.io/openai-agents-python/) twin of
[`examples/python-weather-agent`](../python-weather-agent). It has three parts:
- an Agents SDK agent traced with the [AgentTrace Python SDK](../../python/README.md#openai-agents-sdk);
- a script that replays it from the tool call that failed;
- an offline cassette test.

The Agents SDK runs the loop: `Runner.run` calls the model, runs the tool the model asks for, and calls the model
again. When a tool raises, the run doesn't stop. `@function_tool` hands the model an error message instead, and the
model asks again:

```text
agent weather-agent
  llm   chat gpt-4.1-mini     asks for get_weather
  tool  get_weather           times out (the weather API fails on its first call)
  llm   chat gpt-4.1-mini     reads the tool's error, asks for get_weather again
  tool  get_weather           14°C, light rain
  llm   chat gpt-4.1-mini     "It's 14°C with light rain in Oslo, so yes, take an umbrella."
```

AgentTrace sees each step:
- the run, through `at.trace`;
- each model call, through a `wrap_openai`-wrapped `AsyncOpenAI` given to `OpenAIResponsesModel`;
- the tool, through `@at.wrap(kind="tool")` under `@function_tool`.

The model is a scripted fake: a real `openai.AsyncOpenAI` client whose Responses API requests are answered by
[`agents_weather.py`](agents_weather.py). The example needs no network and no OpenAI API key, and costs nothing.

The Agents SDK's own tracing, which sends traces to OpenAI's platform, is turned off in `agents_weather.py`. AgentTrace doesn't use it.

| File | What it does |
| --- | --- |
| [`agents_weather.py`](agents_weather.py) | The agent, its weather API (flaky and fixed), and the fake model |
| [`main.py`](main.py) | Runs the agent once, sends the trace to the server, prints the trace ID |
| [`replay.py`](replay.py) | Replays a trace from the failed `get_weather` call with the API fixed, prints the diff link |
| [`tests/test_agents_cassette.py`](tests/test_agents_cassette.py) | Replays the committed cassette offline, and replays a fresh recording from its failed tool call |

## 1. Install

You need Python 3.10 or later. Run these commands from this folder. They install:
- the SDK, from this repository's `python/` folder;
- `openai-agents` 0.27.0 and `openai` 3.69.0, the versions this example was tested with;
- `pytest`.

PowerShell:

```powershell
cd examples/python-openai-agents
py -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
```

bash (Linux, macOS, Git Bash):

```bash
cd examples/python-openai-agents
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

## 2. Run the cassette test (no server needed)

PowerShell:

```powershell
.venv\Scripts\python.exe -m pytest
```

bash:

```bash
.venv/bin/python -m pytest
```

The test replays [`tests/cassettes/agents-weather.cassette.json`](tests/cassettes/agents-weather.cassette.json). Both
model calls and the tool are served from the cassette, so no model is called. It fails if the agent makes another
call, sends another input, or ends another way.

An upgrade of `openai-agents` keeps the cassette valid as long as what it sends the model stays the same; its
`User-Agent` header isn't recorded. After an intended change, record the cassette again:

```powershell
$env:AGENTTRACE_RECORD = "all"; .venv\Scripts\python.exe -m pytest; Remove-Item Env:AGENTTRACE_RECORD
```

```bash
AGENTTRACE_RECORD=all .venv/bin/python -m pytest
```

## 3. Record a run to the server

Start the server and create an API key first, as in the main [README's quickstart](../../README.md#quickstart).
The scripts read `AGENTTRACE_API_KEY` and `AGENTTRACE_BASE_URL` (default `http://localhost:4000`) from the shell, or
from the repository's root `.env`.

PowerShell:

```powershell
$env:AGENTTRACE_API_KEY = "at_..."   # or put it in the root .env
$env:PYTHONUTF8 = "1"                # print the ° in the answer correctly
.venv\Scripts\python.exe main.py
```

bash:

```bash
export AGENTTRACE_API_KEY=at_...     # or put it in the root .env
.venv/bin/python main.py
```

It prints the answer, the trace ID, the command that replays it and the trace's page in the web UI:

```text
Answer: It's 14°C with light rain in Oslo, so yes, take an umbrella.
Trace ID: fdce... (6 spans sent, 0 dropped)

Replay it from the failed get_weather call, with the weather API fixed:
  .venv/bin/python replay.py fdce...

Or open it in the web UI:
  http://localhost:4000/traces/fdce...
```

The replay command names the Python that ran `main.py` (`.venv\Scripts\python.exe` on Windows), so you can copy it
as it is. The trace page shows each model call's tokens, with an estimated cost.

## 4. Replay it from the failed call

Pass the trace ID. Without a span ID, `replay.py` asks the server for the `get_weather` call that failed, and
replays from there with the weather API fixed.

PowerShell:

```powershell
.venv\Scripts\python.exe replay.py <trace_id>
```

bash:

```bash
.venv/bin/python replay.py <trace_id>
```

```text
Replaying trace fdce... from span 6f9f..., with the weather API fixed.

  agent weather-agent      ran live (1092 ms)
    llm chat gpt-4.1-mini  served from recording (644 ms, $0)
    tool get_weather       ran live (33 ms)
    llm chat gpt-4.1-mini  ran live (312 ms)

Answer: It's 14°C with light rain in Oslo, so yes, take an umbrella.

No divergences: up to the replay point, every call matched the recording.

Changed after the replay point (3):
  input_mismatch: llm 'chat gpt-4.1-mini' has another input than the recorded llm 'chat gpt-4.1-mini' (b73b...)
  missing_call: The recorded tool 'get_weather' (6584...) was not called in the replay
  missing_call: The recorded llm 'chat gpt-4.1-mini' (a964...) was not called in the replay

Replay trace ID: a2ba... (4 spans sent, 0 dropped)
Compare it with the recording in the web UI:
  http://localhost:4000/diff?base=fdce...&head=a2ba...
```

- **Before the failed call:** the first model call is served from the recording. It isn't sent again and costs
  nothing.
- **Why the served call takes hundreds of milliseconds:** its time is what serving took, which is building the
  `Response` the Agents SDK gets back. The first `Response` a process builds pays the `openai` package's one-time
  model setup: pydantic builds the schema of the large Responses API types then, about 400 ms here, and later ones
  take about 1 ms. A live call pays the same cost; in the recording, the first model call took 591 ms and the others
  about 60 ms.
- **From the failed call on:** everything runs live. `get_weather` now succeeds, so the model answers at once:
  - its input differs from the recorded second call, which carried the tool's error, so that's an `input_mismatch`
    after the replay point;
  - the retry and the answer after it are gone, so those are the two `missing_call`s.

Open the link to see the two runs side by side. To replay from another step, pass its span ID as a second argument.

## Tests in CI

- **Cassette test:** the Python workflow runs this folder's cassette test with the dev extra's `openai-agents`.
- **End to end:** [`python/tests/test_agents_example_e2e.py`](../../python/tests/test_agents_example_e2e.py) runs `main.py`, then `replay.py`, against a real server when `TEST_DATABASE_URL` is set. It checks the replay hint, the served step's printed time and the diff through the API:
  - the first model call was served;
  - `get_weather` went from error to ok and is the first divergence;
  - the retry is gone.
