# Python weather agent

The Python twin of [`examples/basic-agent`](../basic-agent): a small weather agent traced with the
[Reincarn8 Python SDK](../../python/README.md), a script that replays it from the step that failed,
and an offline cassette test.

The agent asks the model which tool to use, calls `get_weather`, and answers:

```text
agent weather-agent
  llm   chat gpt-4o-mini      asks for get_weather
  tool  get_weather           times out (the weather API fails on its first call)
  tool  get_weather           retried: 14°C, light rain
  llm   chat gpt-4o-mini      "It's 14°C with light rain in Oslo, so yes, take an umbrella."
```

The model is a scripted fake: a real `openai.OpenAI` client whose HTTP requests are answered by
[`weather_agent.py`](weather_agent.py). It needs no network and no OpenAI API key, and costs nothing.

| File | What it does |
| --- | --- |
| [`weather_agent.py`](weather_agent.py) | The agent, its weather API (flaky and fixed), and the fake model |
| [`main.py`](main.py) | Runs the agent once, sends the trace to the server, prints the trace ID |
| [`replay.py`](replay.py) | Replays a trace from the failed `get_weather` call with the API fixed, prints the diff link |
| [`tests/test_weather_cassette.py`](tests/test_weather_cassette.py) | Replays the committed cassette offline with the pytest plugin |

## 1. Install

You need Python 3.10 or later. Run these from the repository root. They install the SDK from this
repository's `python/` folder, plus `openai` (for the client the fake answers) and `pytest`.

PowerShell:

```powershell
cd examples/python-weather-agent
py -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
```

bash (Linux, macOS, Git Bash):

```bash
cd examples/python-weather-agent
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

With [uv](https://docs.astral.sh/uv/), from this folder: `uv venv` then `uv pip install -r requirements.txt`.

## 2. Run the cassette test (no server needed)

PowerShell:

```powershell
.venv\Scripts\python.exe -m pytest
```

bash:

```bash
.venv/bin/python -m pytest
```

The test replays [`tests/cassettes/weather.cassette.json`](tests/cassettes/weather.cassette.json):
both model calls and the tool are served from the cassette, so no model is called. It fails if the
agent makes another call, sends another input, or ends another way. After an intended change, record
the cassette again:

```powershell
$env:REINCARN8_RECORD = "all"; .venv\Scripts\python.exe -m pytest; Remove-Item Env:REINCARN8_RECORD
```

```bash
REINCARN8_RECORD=all .venv/bin/python -m pytest
```

## 3. Record a run to the server

Start the server and create an API key first, as in the main [README's quickstart](../../README.md#quickstart).
The scripts read `REINCARN8_API_KEY` and `REINCARN8_BASE_URL` (default `http://127.0.0.1:4000`) from the
shell, or from the repository's root `.env`.

PowerShell:

```powershell
$env:REINCARN8_API_KEY = "at_..."   # or put it in the root .env
$env:PYTHONUTF8 = "1"                # print the ° in the answer correctly
.venv\Scripts\python.exe main.py
```

bash:

```bash
export REINCARN8_API_KEY=at_...     # or put it in the root .env
.venv/bin/python main.py
```

It prints the answer, the trace ID, the command that replays it and the trace's page in the web UI:

```text
Answer: It's 14°C with light rain in Oslo, so yes, take an umbrella.
Trace ID: 3f2a... (5 spans sent, 0 dropped)

Replay it from the failed get_weather call, with the weather API fixed:
  .venv/bin/python replay.py 3f2a...

Or open it in the web UI:
  http://localhost:4000/traces/3f2a...
```

The replay command names the Python that ran `main.py` (`.venv\Scripts\python.exe` on Windows), so you can
copy it as it is.

## 4. Replay it from the failed call

Pass the trace ID. Without a span ID, `replay.py` asks the server for the `get_weather` call that
failed and replays from there, with the weather API fixed.

PowerShell:

```powershell
.venv\Scripts\python.exe replay.py <trace_id>
```

bash:

```bash
.venv/bin/python replay.py <trace_id>
```

```text
Replaying trace 3f2a... from span 9c1d..., with the weather API fixed.

  agent weather-agent     ran live (89 ms)
    llm chat gpt-4o-mini  served from recording (41 ms, $0)
    tool get_weather      ran live (21 ms)
    llm chat gpt-4o-mini  ran live (40 ms)

Answer: It's 14°C with light rain in Oslo, so yes, take an umbrella.

No divergences: up to the replay point, every call matched the recording.

Changed after the replay point (1):
  missing_call: The recorded tool 'get_weather' (74c7...) was not called in the replay

Replay trace ID: 7b04... (4 spans sent, 0 dropped)
Compare it with the recording in the web UI:
  http://localhost:4000/diff?base=3f2a...&head=7b04...
```

- **Before the failed call:** the first model call is served from the recording. It isn't sent again and
  costs nothing. Its time is what serving took: building the `ChatCompletion` your code gets back. In a
  fresh process the first one built pays the `openai` package's one-time model setup, so it takes tens of
  milliseconds; later ones take about 1 ms.
- **From the failed call on:** everything runs live. `get_weather` now succeeds, so the retry is gone,
  which is the `missing_call` after the replay point.

Open the link to see the two runs side by side. Pass a span ID as a second argument to replay from
another step.

## Tests in CI

- The Python workflow runs this folder's cassette test.
- [`python/tests/test_example_e2e.py`](../../python/tests/test_example_e2e.py) runs `main.py`, then
  `replay.py`, against a real server when `TEST_DATABASE_URL` is set. It then checks through the API that
  the diff's first divergence is the `get_weather` call, and that the LLM call before it was served.
