# Reincarn8

[![CI](https://github.com/harshdeepsingh888-ps/reincarn8/actions/workflows/ci.yml/badge.svg)](https://github.com/harshdeepsingh888-ps/reincarn8/actions/workflows/ci.yml)

Reincarn8 is a **replay-first debugger for AI agents**. It works with any
agent framework, and TypeScript comes first.

> Reproduce any agent failure from the exact step it broke, without paying again
> for the steps before it.

![A 13-second demo: the trace list shows three runs of the example agent and a replay. One run is opened and its failed get_weather call selected, showing WeatherTimeoutError. Its replay is compared with it, and Jump to first divergence selects get_weather, changed from error to ok.](docs/screenshots/demo.gif)

- **Record:** an SDK captures every agent step, LLM call and tool call as
  spans.
- **Replay from step N:** steps 1..N-1 return their recorded outputs, step N
  onward runs live, and the two runs are compared.
- **Traces as tests:** recorded traces become regression tests in CI.

See [docs/VISION.md](docs/VISION.md) for the principles and the roadmap.

| Traces | A failed tool call, and why | A replay compared with its recording |
| --- | --- | --- |
| ![The trace list: three runs of the example agent, each OK with one failed span](docs/screenshots/trace-list.png) | ![A trace's span tree and timeline, with the failed get_weather span selected and its WeatherTimeoutError shown](docs/screenshots/trace-detail.png) | ![The diff page: the first LLM call served from the recording, get_weather changed from error to ok and marked as the first divergence](docs/screenshots/diff.png) |

**Status:** Phases 1 to 5 are done.

- **Storage:** the server stores spans and serves traces.
- **Recording:** the TypeScript SDK, [`@reincarn8/sdk`](packages/sdk/README.md), records spans from your code.
  - OpenAI, Anthropic and Vercel AI SDK calls are traced automatically. You can also send
spans with plain HTTP. The wire contract is in
[docs/INGESTION_API.md](docs/INGESTION_API.md). The trace viewer shows
where a run failed, why, and what it cost. **Replay** re-runs a recorded
trace from any step, serving the steps before it from the recording, and
the viewer compares the two runs: see [docs/REPLAY.md](docs/REPLAY.md).

**Traces as tests:** a recorded run replays offline as a regression test, in CI too:
- [`@reincarn8/sdk/testing`](docs/TESTING.md);
- the [`reincarn8` CLI](packages/cli/README.md);
- a [GitHub Action](actions/replay-tests/action.yml).

## 60-second quickstart

You need Docker, Node.js 20.19 or later, and a clone of this repository.
The first image build takes a few minutes. After that, getting from
nothing to a replayed run takes under a minute. The example agent uses
a scripted model, so no model API key is needed.

1. Start Reincarn8 and create a key:

   ```bash
   docker compose -f docker-compose.full.yml up -d --build --wait
   docker compose -f docker-compose.full.yml exec server npm run keys:create -- --project demo
   ```

2. Set the key, then install:

   ```bash
   export REINCARN8_API_KEY=<the at_... key>
   npm install
   ```

   In PowerShell, set the key with `$env:REINCARN8_API_KEY = "<the at_... key>"` instead.

3. Run the example agent:

   ```bash
   npm start -w examples/basic-agent
   ```

   Its `get_weather` call times out once, and is retried.

4. Replay that run from the failed call, with the weather API fixed:

   ```bash
   npm run replay -w examples/basic-agent -- <traceId>
   ```

   The model call before `get_weather` is served from the recording.

5. Open http://localhost:4000 and paste the key. The replay script prints
   a link to the diff page, which shows the two runs side by side.

To run from source instead, with the server in watch mode, follow the
next section. First stop this server, which uses the same port, and clear
its key, which would be used instead of the one in `.env`:

```bash
docker compose -f docker-compose.full.yml stop
unset REINCARN8_API_KEY
```

In PowerShell, clear the key with `Remove-Item Env:REINCARN8_API_KEY`.

## Quickstart

You need Node.js 20.19 or later (or 22.12 or later) and Docker.

1. Start PostgreSQL 16:

   ```bash
   docker compose up -d
   ```

   It listens on `127.0.0.1:5432`. If something else already uses that port,
   run `POSTGRES_PORT=55432 docker compose up -d` instead, and change the port
   in `DATABASE_URL` in step 2 to match. In PowerShell:

   ```powershell
   $env:POSTGRES_PORT = "55432"
   docker compose up -d
   ```

2. Create your `.env` (on Windows: `copy .env.example .env`):

   ```bash
   cp .env.example .env
   ```

3. Install dependencies and create the tables:

   ```bash
   npm install
   npm run db:migrate
   ```

4. Create a project and an API key:

   ```bash
   npm run keys:create -- --project "my-agent"
   ```

   The key (`at_...`) is printed **once**. Only its hash is stored, so copy it
   now.

5. Start the server on port 4000:

   ```bash
   npm run dev
   ```

## Trace an agent with the SDK

[`examples/basic-agent`](examples/basic-agent/src/agent.ts) is a small
weather agent traced with [`@reincarn8/sdk`](packages/sdk/README.md). Its
OpenAI-compatible client is a fake, so it needs no OpenAI key. It runs:

- an agent span, `weather-agent`;
- an LLM call that asks for the weather tool;
- the `get_weather` tool, which times out once and is retried;
- an LLM call that writes the answer.

With the server from the quickstart running, add the key from step 4 to
`.env`:

```bash
REINCARN8_API_KEY=at_...
```

The example loads `.env` itself, with `process.loadEnvFile` (Node.js
20.12 or later). On an older Node.js, export `REINCARN8_API_KEY` in your
shell instead. Then run the example in a second terminal:

```bash
npm run example
```

```text
Answer: It's 14°C with light rain in Oslo, so yes, take an umbrella.
Trace ID: e1d55672316a44ac0881f7b9636d65bb (5 spans sent, 0 dropped)

Fetch it with:
  curl -H "Authorization: Bearer $REINCARN8_API_KEY" http://127.0.0.1:4000/v1/traces/e1d55672316a44ac0881f7b9636d65bb
```

The curl command reads the key from your shell, so export it first
(`export REINCARN8_API_KEY=at_...`). On Windows the example prints the
PowerShell form instead, `curl.exe` with `$env:REINCARN8_API_KEY`; set the
key with `$env:REINCARN8_API_KEY = "at_..."`.

The trace has status `ok`, 5 spans and 1 error. The first `get_weather`
call failed, but the retry succeeded and the agent answered. Its 4 steps
come back as children of `weather-agent`, in the order they ran, with the
token counts of both LLM calls.

### Vercel AI SDK

An [AI SDK](https://ai-sdk.dev) agent is traced by a middleware on its
model and a wrapper around its tools:

```ts
import { reincarn8Middleware, traceTools } from "@reincarn8/sdk";
import { generateText, wrapLanguageModel } from "ai";

const model = wrapLanguageModel({ model: yourModel, middleware: reincarn8Middleware() });
const result = await r8.trace("agent", () =>
  generateText({ model, tools: traceTools({ weather }), prompt: "Umbrella in Oslo?" }),
);
```

Every model call is an `llm` span and every tool execution a `tool`
span, with `generateText` and `streamText` alike. Both replay from any
step. Details, and what is not supported, are in
[docs/AI_SDK.md](docs/AI_SDK.md).

## Open the trace viewer

Build once, then start the server. It serves the viewer and the API on
the same port:

```bash
npm run build
npm start          # http://localhost:4000
```

Open http://localhost:4000 and connect with the key from step 4. The
server URL defaults to the page's own address.

- **Traces** lists runs, newest first: status, duration, spans, errors,
  tokens and cost. Filter by status or name; both stay in the URL, so a
  filtered list can be shared. **Live** polls for new runs every 3
  seconds while the tab is visible.
- **Costs** a call does not report are estimated from OpenAI's and Anthropic's list prices and shown with `≈`: see [docs/COSTS.md](docs/COSTS.md).
- **A trace** shows its span tree next to a timeline. Failed spans are
  red; **Jump to first error** goes to the earliest one. Select a span (or
  use the arrow keys and Enter) to see its error and stack, its input and
  output, and its attributes. LLM calls read as a transcript (OpenAI Chat
  Completions, Anthropic Messages, OpenAI Responses), with the raw JSON a
  click away.

If `packages/web/dist` is missing, `npm start` serves only the API and says
so once at startup.

To work on the viewer, run the server and Vite side by side:

```bash
npm run dev        # API on :4000
npm run dev:web    # viewer on http://localhost:5173, proxying /v1 to :4000
```

### Where the API key is kept

The viewer keeps the key in this browser's `localStorage`, so a reload does
not ask for it again. **Disconnect** removes it, and so does any 401 (a
revoked key sends you back to Connect with an explanation). The key is sent
only in the `Authorization` header, never in a URL.

Anything running in the page can read `localStorage`, so the viewer treats
agent payloads as untrusted: every input, output, error and attribute is
rendered as text. It never renders HTML or Markdown from them, so
`<img src=x onerror=alert(1)>` shows up as those characters. The server's
Content-Security-Policy allows scripts, styles and connections only from
its own origin, so injected markup could neither run nor send the key
elsewhere. More in [packages/web/README.md](packages/web/README.md).

## Replay a run from any step

With the example's trace recorded, replay it from the `get_weather` call that
failed, this time with the weather API fixed:

```bash
npm run replay -w examples/basic-agent -- <traceId>
```

```text
Replaying trace e38b03f481a90be7afca1039d1a27b8a from span 98c0f8d81ebc5d34, with the weather API fixed.

  agent weather-agent     ran live (95 ms)
    llm chat gpt-4o-mini  served from recording (4 ms, $0)
    tool get_weather      ran live (25 ms)
    llm chat gpt-4o-mini  ran live (37 ms)

Answer: It's 14°C with light rain in Oslo, so yes, take an umbrella.

No divergences: up to the replay point, every call matched the recording.

Changed after the replay point (1):
  missing_call: The recorded tool "get_weather" (f0acff8f87a6b1cc) was not called in the replay

Replay trace ID: ba1c8f92a7eecd60517810488c3f3aaa (4 spans sent, 0 dropped)
Compare it with the recording in the web UI:
  http://localhost:4000/diff?base=e38b03f481a90be7afca1039d1a27b8a&head=ba1c8f92a7eecd60517810488c3f3aaa
```

The first LLM call was served from the recording: no network, no tokens.
`get_weather` and everything after it ran live. The tool succeeded this
time, so the retry the recording has never happened. Open the printed link
(the server from [Open the trace viewer](#open-the-trace-viewer) serves it)
to compare the two runs:

![The diff page: the replay's first LLM call served from the recording, get_weather changed from error to ok and marked as the first divergence, the retry only in the recording](docs/screenshots/diff.png)

In your own code, wrap the agent's entry point in `r8.replay`. Every span in
the viewer has **Replay from here**, which gives you this snippet with the
IDs filled in:

```ts
const result = await r8.replay(
  {
    sourceTraceId: "<trace id>",
    fromSpanId: "<span id>",
  },
  () => runMyAgent(question),
);
await r8.flush();
console.log(result.traceId, result.divergences);
```

Wrap anything with side effects (email, payments, writes) as kind `"tool"`:
tools are served before the replay point, and after it a tool call with a
new input is blocked unless you allow it with `liveTools`. What can be
replayed, the limitations and the whole API are in
[docs/REPLAY.md](docs/REPLAY.md).

## Traces as tests

Record a run once, commit the cassette, and replay it offline in every test run:

```ts
import { createReincarn8 } from "@reincarn8/sdk";
import { cassetteTest } from "@reincarn8/sdk/testing";

test("the weather agent", async () => {
  const r8 = createReincarn8({ enabled: false });
  const { value } = await cassetteTest({
    reincarn8: r8,
    cassette: "test/cassettes/weather.cassette.json",
    run: () => runAgent(r8, client),
  });
  assert.match(value.answer, /umbrella/);
});
```

The test fails when the agent makes another call, with another input, or
ends another way. No model is called. Record or re-record the cassette with
`REINCARN8_RECORD=missing` or `all`. Both examples do this:
- [`examples/basic-agent/test/weather.cassette.test.ts`](examples/basic-agent/test/weather.cassette.test.ts);
- [`examples/study-agent`](examples/study-agent/README.md).

To turn a trace from the viewer into a test, pull it with the CLI. In a
clone, run `npm install` and `npm run build` first:

```bash
npx reincarn8 pull <traceId>        # .reincarn8/cassettes/<name>-<id>.cassette.json
npx reincarn8 inspect <file>        # the span tree, in the terminal
```

`pull` reads the key from your shell, not from `.env`: run
`export REINCARN8_API_KEY=at_...` first, or
`$env:REINCARN8_API_KEY = "at_..."` in PowerShell. Set `REINCARN8_BASE_URL`
too if the server isn't at `http://localhost:4000`.

> **Note:** `@reincarn8/sdk` and `@reincarn8/cli` are not published to npm yet, so use them from a clone for now.

In GitHub Actions, the [replay-tests action](actions/replay-tests/action.yml) does three things:
- runs the tests with `REINCARN8_RECORD=none`;
- writes a summary of every replay to the job summary;
- uploads the reports.

```yaml
- uses: harshdeepsingh888-ps/reincarn8/actions/replay-tests@master
  with:
    command: npm test
```

The full workflow is in [docs/TESTING.md](docs/TESTING.md).

## Python

The [Python SDK](python/README.md) records the same spans as the TypeScript SDK, wraps OpenAI and Anthropic
clients, and replays runs and cassette tests the same way. It needs Python 3.10 or later and has no runtime
dependencies.

It isn't on PyPI yet, so install it from this repository:

```bash
pip install "git+https://github.com/harshdeepsingh888-ps/reincarn8#subdirectory=python"
```

[`examples/python-weather-agent`](examples/python-weather-agent/README.md) is the Python twin of
`examples/basic-agent`:
- `main.py` records a run in which the weather API times out once;
- `replay.py <trace_id>` replays it from the failed call with the API fixed, and prints the diff link;
- its pytest cassette test replays offline.

[`examples/python-openai-agents`](examples/python-openai-agents/README.md) does the same with an
[OpenAI Agents SDK](https://openai.github.io/openai-agents-python/) agent: `Runner.run` over a wrapped `AsyncOpenAI`,
with its function tool traced.

Each example's README gives the commands for PowerShell and bash.

## Self-hosting

One container serves the API and the UI, beside PostgreSQL 16:

```bash
docker compose -f docker-compose.full.yml up -d --build
docker compose -f docker-compose.full.yml exec server npm run keys:create -- --project my-app
```

The server applies its migrations on start. `GET /healthz` checks the database.

[docs/SELF_HOSTING.md](docs/SELF_HOSTING.md) covers:
- the environment variables;
- backups with `pg_dump`;
- upgrading;
- running behind a reverse proxy;
- notes for Render, Railway and Fly.io.

## OpenTelemetry

Any OpenTelemetry exporter can send traces to `POST /otlp/v1/traces`. This includes the Vercel AI SDK's `experimental_telemetry`. Configure the exporter with:

```bash
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4000/otlp/v1/traces
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf   # or http/json
OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20<your API key>
```

The GenAI semantic conventions map onto spans:
- the operation becomes the kind;
- model, provider, tokens, messages and tool arguments fill their own fields.

These traces show in the viewer, but they cannot be replayed. See [docs/OTLP.md](docs/OTLP.md).

## Send and fetch a trace with HTTP

[`examples/trace.json`](examples/trace.json) holds a 3-span trace:

- an agent span,
- the agent's LLM call,
- a weather tool call made from that LLM call, which timed out.

Run these commands in a second terminal, from the repository root.

```bash
export REINCARN8_API_KEY="at_..."   # the key from step 4

# Ingest the trace
curl -s -X POST http://127.0.0.1:4000/v1/spans \
  -H "Authorization: Bearer $REINCARN8_API_KEY" \
  -H "Content-Type: application/json" \
  --data-binary @examples/trace.json
# {"accepted":3,"duplicates":0}

# List traces, newest first
curl -s "http://127.0.0.1:4000/v1/traces?limit=10" \
  -H "Authorization: Bearer $REINCARN8_API_KEY"

# Fetch the trace with its span tree
curl -s http://127.0.0.1:4000/v1/traces/4bf92f3577b34da6a3ce929d0e0e4736 \
  -H "Authorization: Bearer $REINCARN8_API_KEY"
```

Sending the same batch again is safe: it returns
`{"accepted":0,"duplicates":3}` and changes nothing.

The list shows one trace with status `ok`, 3 spans and 1 error. The tool
call failed but the agent still answered, and a trace takes its status from
its root span. The detail response nests `get_weather` under `chat` under
`weather-agent`. The full response is in
[docs/INGESTION_API.md](docs/INGESTION_API.md#example).

In PowerShell, use `curl.exe` and quote the `@` argument:

```powershell
$env:REINCARN8_API_KEY = "at_..."
curl.exe -s -X POST http://127.0.0.1:4000/v1/spans -H "Authorization: Bearer $env:REINCARN8_API_KEY" -H "Content-Type: application/json" --data-binary "@examples/trace.json"
curl.exe -s http://127.0.0.1:4000/v1/traces/4bf92f3577b34da6a3ce929d0e0e4736 -H "Authorization: Bearer $env:REINCARN8_API_KEY"
```

## API

| Route | Auth | Purpose |
| --- | --- | --- |
| `POST /v1/spans` | API key | Ingest 1–1000 spans. Idempotent and all-or-nothing |
| `GET /v1/traces?limit=&cursor=&status=&q=&replayOf=` | API key | List traces, newest first, with keyset pagination. Filter by status, by name, and to the replays of a trace |
| `GET /v1/traces/:traceId?payloads=false` | API key | One trace: summary, span tree and orphans. `payloads=false` leaves out inputs, outputs and attributes |
| `GET /v1/traces/:traceId/spans/:spanId` | API key | One span with its input, output, error and attributes |
| `GET /v1/traces/:traceId/cassette` | API key | The trace in the form the SDK replays from, spans by sequence. 409 when it cannot be replayed |
| `GET /v1/diff?base=&head=` | API key | Two traces aligned span by span: each pair's state and what changed, totals, what a replay saved, and the first divergence |
| `GET /health` | none | Liveness check |
| `GET /`, `/connect`, `/traces/...`, `/diff` | none (the page asks for a key) | The trace viewer, when `packages/web/dist` is built |

Every field, limit and status code is in
[docs/INGESTION_API.md](docs/INGESTION_API.md).

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | (required) | PostgreSQL connection string |
| `PORT` | `4000` | HTTP port |
| `HOST` | `127.0.0.1`; in the Docker image, `0.0.0.0` | The address the server listens on. The default is this machine only. **`0.0.0.0` exposes the server to your network**, over plain HTTP: see [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md#behind-a-reverse-proxy) |
| `INGEST_MAX_BODY_BYTES` | `5242880` (5 MiB) | Largest `POST /v1/spans` body, measured after decompression |
| `REINCARN8_ESTIMATE_COSTS` | `true` | `false` stops estimating the cost of LLM calls that report none. See [docs/COSTS.md](docs/COSTS.md) |
| `REINCARN8_PRICES_FILE` | unset | A JSON file of your own prices, laid over the built-in list prices. Checked at startup. See [docs/COSTS.md](docs/COSTS.md#your-own-prices) |
| `REINCARN8_RETENTION_DAYS` | unset (keep forever) | Delete traces, with their spans, that started more than this many days ago. Checked hourly; `0` or unset keeps everything. `npm run traces:prune` deletes once. See [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md#retention) |
| `TEST_DATABASE_URL` | unset | Database for the integration and end-to-end tests. They are skipped when this is unset |
| `REINCARN8_PERF` | unset | With `1`, the server's 2,000-span diff timing test holds its strict bound, a 300 ms median, instead of the default 2,000 ms. Use it on a quiet machine |
| `REINCARN8_API_KEY` | unset | The SDK's API key. Read by the SDK and `npm run example` |
| `REINCARN8_BASE_URL` | `http://localhost:4000`; in Python, `http://127.0.0.1:4000` | The server the SDK sends spans to |
| `REINCARN8_UI_DIR` | `packages/web/dist` | The built viewer the server serves |
| `REINCARN8_DEV_API_URL` | `http://localhost:4000` | Where `npm run dev:web` proxies `/v1` |

## How Reincarn8 compares

Reincarn8 sits next to tools that each solve part of this. The Reincarn8
column points at code in this repository. The other columns describe each
project's documented focus as of December 2026. They are not a feature
audit; check each project's docs.

| | Reincarn8 | Laminar | LangGraph time travel | Temporal |
| --- | --- | --- | --- | --- |
| What it is | Tracing, replay from a step, and traces as tests, for agents in any framework | Open-source observability for LLM apps: OpenTelemetry-based tracing, and evals that can run in CI | Replaying and forking a LangGraph run from a saved checkpoint | Durable execution: workflows survive crashes by replaying their event history |
| What you change in your code | Wrap the model clients and tools (`wrapOpenAI`, `wrapAnthropic`, `reincarn8Middleware`, `traceTools`, `r8.wrap`; in Python, `wrap_openai`, `wrap_anthropic`, `r8.wrap`) | Add its SDK and instrumentation | Build the agent as a LangGraph graph, with a checkpointer | Write the agent as deterministic workflows and activities |
| What a replay starts from | Recorded spans: each LLM and tool call's input and output ([cassette](packages/server/src/modules/tracing/cassette.ts)) | n/a | The graph state saved at each step | The workflow's event history |
| Earlier steps on replay | Served from the recording, matched by input; a changed input is a divergence ([session.ts](packages/sdk/src/replay/session.ts)) | n/a | Not re-run: execution resumes from the checkpoint's state | Activity results come from history; workflow code re-runs deterministically |
| Recorded runs as offline tests | `cassetteTest` ([testing.ts](packages/sdk/src/testing.ts)); in Python, `cassette_test` and a pytest fixture ([python/README.md](python/README.md#record-and-cassette-tests)) | Evals over datasets (a different idea: scores outputs, does not replay calls) | No | No |
| Self-hosted | Yes: Node.js and PostgreSQL | Yes | Yes (the library) | Yes |

Where Reincarn8 is behind:
- It has SDKs for TypeScript and Python only.
- It has no evals.
- Its replay relies on your code: code that runs again must be deterministic, and a served call's side effects do not happen (see [docs/REPLAY.md](docs/REPLAY.md#limitations)).
- It does not offer durable execution.

## Tests

```bash
npm run typecheck
npm test
npm run build
```

Each runs in every package. `npm test` needs no database. The tests that
need PostgreSQL are skipped, with a message saying so, unless
`TEST_DATABASE_URL` points at a disposable database. When it is set, the
tests apply the migrations to that database first. Two suites need it:

- the server's integration tests;
- the end-to-end tests in `examples/basic-agent`. They run the example agent
  against the server app, started in the test process, send the spans over
  HTTP, and check the trace they read back. The replay tests record a run,
  replay it (from the failed tool with the API fixed, from the last LLM call,
  with a tool blocked and then allowed), and check the replay's steps, its
  divergences and `GET /v1/diff`. Another records inputs that PostgreSQL
  stores differently from how they were sent (key order, unicode, NUL, lone
  surrogates, floats such as `1.0` and `1e21`, a value cut by
  `maxPayloadBytes`) and checks that the replay still matches every one.

The viewer's tests (Vitest and Testing Library, in `packages/web`) cover the
waterfall maths, tree flattening, the transcript parsers, the API client's
errors, and the pages, including that a payload of HTML is rendered as
text.

A contract test in the server package checks that whatever an application
hands the SDK (circular objects, BigInt, NUL characters, 5 MB strings),
the spans it sends pass the server's validation, in request bodies under
the server's size limit.

With the compose database:

```bash
docker compose exec postgres createdb -U postgres reincarn8_test
TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/reincarn8_test npm test
```

In PowerShell:

```powershell
docker compose exec postgres createdb -U postgres reincarn8_test
$env:TEST_DATABASE_URL = "postgresql://postgres:postgres@127.0.0.1:5432/reincarn8_test"
npm test
```

### Browser tests

Playwright tests drive the real viewer. They build the UI, migrate the test
database, create a project and key, start the server on port 4100, and run
the example agent three times. In a second project they record the example
once more and replay it with `npm run replay`'s script.

- The smoke test connects in Chromium, opens a trace, checks its 5 spans,
  selects the failed `get_weather` span and finds its `WeatherTimeoutError`,
  then checks that **Jump to first error** moves keyboard focus to the tree.
- The diff test, in light and in dark mode, opens the replay, follows
  **Compare with source**, checks the summary, and checks that **Jump to
  first divergence** moves focus to the failed `get_weather` call, which
  changed from error to ok.

They fail on any console error or CSP violation. Their screenshots go to
`packages/web/test-results/`, so a run leaves the working tree unchanged.

```bash
npx playwright install chromium    # once
TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/reincarn8_test npm run test:e2e
```

In PowerShell, set the variable first:

```powershell
$env:TEST_DATABASE_URL = "postgresql://postgres:postgres@127.0.0.1:5432/reincarn8_test"
npm run test:e2e
```

They are skipped unless `TEST_DATABASE_URL` is set. (`npm run test:e2e` sets
`E2E=1` itself, through a small node launcher; a bare `npx playwright test`
skips the tests unless `E2E=1` is set too.)

The README's screenshots and demo GIF in `docs/screenshots/` are made by
`npm run demo:capture`, which needs Docker and Playwright's Chromium (or set
`REINCARN8_CAPTURE_CHROMIUM` to another Chromium or Chrome). Two captures
give identical files: see
[Regenerating the visuals](docs/launch/demo-script.md#regenerating-the-visuals).
The older `npm run screenshots -w packages/web` writes the same three PNGs
at 1× from these tests, with real times and IDs.

## Layout

The repository is an npm workspace. Run every command above from the root:
it delegates to the right package.

| Path | Contents |
| --- | --- |
| `packages/server/` | The API server, `@reincarn8/server` |
| `packages/sdk/` | The TypeScript SDK, `@reincarn8/sdk` |
| `packages/web/` | The trace viewer, `@reincarn8/web` (React, Vite) |
| `packages/cli/` | The `reincarn8` command line, `@reincarn8/cli` |
| `python/` | The Python SDK, with its pytest plugin for cassette tests |
| `examples/basic-agent/` | An example agent traced with the SDK, a script that replays it, and its cassette test |
| `examples/study-agent/` | A Vercel AI SDK agent on a local model, with cassette and replay tests |
| `examples/python-weather-agent/` | The weather agent in Python: record, replay from the failed call, and a cassette test |
| `examples/python-openai-agents/` | The weather agent on the OpenAI Agents SDK: record, replay from the failed tool call, and a cassette test |
| `actions/replay-tests/` | The GitHub Action that runs cassette tests and summarizes them |
| `scripts/` | `with-env.mjs` (set variables portably in npm scripts) and `pack-test.mjs` |
| `docs/` | The vision, the ingestion contract, replay, testing, the AI SDK, releasing, and screenshots |

The server source is under `packages/server/src/`.

| Path | Contents |
| --- | --- |
| `modules/tracing/` | Span validation, ingestion, trace queries, tree building, cursors, cassettes, the trace diff |
| `modules/auth/` | API keys and the bearer-token middleware |
| `middleware/` | The shared JSON error handler |
| `shared/` | Errors, JSON types and request validators used by every module |
| `config/` | Database pool, migration runner, limits, and loading the root `.env` |
| `web/` | Serving the built viewer, and the security headers |
| `scripts/` | The admin commands: `npm run keys:create`, `keys:revoke` and `traces:prune` |

Migrations live in `packages/server/migrations/`. `002_create_tracing_tables.sql` maps
every span column to its OpenTelemetry GenAI attribute.

## License

MIT. See [LICENSE](LICENSE).
