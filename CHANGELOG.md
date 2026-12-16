# Changelog

User-visible changes to every part of this repository: the server, the web UI, the TypeScript SDK (with
`@reincarn8/cli` and the `replay-tests` GitHub Action), the Python SDK, and the examples and docs.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). A release
moves its entries out of Unreleased into a section of its own (see [docs/RELEASING.md](docs/RELEASING.md) and
[python/RELEASING.md](python/RELEASING.md)):
- `[<version>]` is a release of the npm packages, with the server, the web UI, the examples and the docs as they were then;
- `[python-v<version>]` is a release of the Python SDK.

## [Unreleased]

## [0.2.0] - YYYY-MM-DD

The first release on npm.

### Renamed from AgentTrace

The project was called AgentTrace and is now **Reincarn8**. Nothing had been published, so the old names are gone,
with no aliases. Every entry below uses the new names. (#33, #38)

| What | Before | Now |
| --- | --- | --- |
| npm packages | `@agenttrace/sdk`, `@agenttrace/cli` | `@reincarn8/sdk`, `@reincarn8/cli` |
| Python package and module | `agenttrace` | `reincarn8` |
| Commands | `agenttrace`, `python -m agenttrace` | `reincarn8`, `python -m reincarn8` |
| TypeScript names | `createAgentTrace`, `agentTraceMiddleware`, `AgentTrace*` types | `createReincarn8`, `reincarn8Middleware`, `Reincarn8*` types |
| Python names | `AgentTrace`, `agent_trace=`, `at=` (cassette tests), `agenttrace_cassette` | `Reincarn8`, `reincarn8=`, `reincarn8=`, `reincarn8_cassette` |
| Environment variables | `AGENTTRACE_*` | `REINCARN8_*` |
| Span attributes | `agenttrace.*` | `reincarn8.*` |
| Cassettes | format `agenttrace.cassette`, in `.agenttrace/` | format `reincarn8.cassette`, in `.reincarn8/` |
| Docker image, Compose project, volumes and databases | `agenttrace…` | `reincarn8…` |

API keys (`at_…`) and the `/v1` and `/otlp` paths are unchanged. The GitHub repository is now
`harshdeepsingh888-ps/reincarn8`; links to the old address redirect. (#39)

> **Note:** For a short time, unreleased builds used the name Obsyra. If you ran one, follow the same steps with that
> name: `OBSYRA_*` variables, `obsyra…` Docker volumes and databases, and `.obsyra/` cassettes are no longer used.
> Migration 010 renames the keys in stored spans.

If you ran it before the rename:

- **Settings:** rename the variables in your `.env` and your agents' environment. The old names are ignored.
- **Your own PostgreSQL keeps working,** with `DATABASE_URL` as it is. Migrations 009 and 010 rename the keys in
  stored spans, so recorded runs can still be replayed and compared. Each reads every span once, so the first start takes
  longer on a large database: 009 alone took 55 seconds for 200,000 spans (848 MB) when we measured it. Allow about
  twice that for both.
- **Docker Compose starts with an empty database,** because its volume has a new name. To keep the traces of a
  self-hosted server:
  1. Before you update, back up the old database and stop it:

     ```bash
     docker compose -f docker-compose.full.yml exec postgres pg_dump -U postgres -d agenttrace -Fc -f /tmp/reincarn8.dump
     docker compose -f docker-compose.full.yml cp postgres:/tmp/reincarn8.dump ./reincarn8.dump
     docker compose -f docker-compose.full.yml down
     ```

  2. Update, start the new version and restore the file ("Backups" in `docs/SELF_HOSTING.md`).
  3. Run `docker compose -f docker-compose.full.yml restart server`, which applies migrations 009 and 010.
- **The development database** (`docker-compose.yml`) also starts empty, and is now called `reincarn8`: change the end
  of `DATABASE_URL` to match.
- **The old volumes stay on disk** until you delete them, with everything in them:
  `docker volume rm agenttrace-selfhost_agenttrace-data` for self-hosting, and
  `docker volume rm agenttrace_agenttrace-pgdata` for development (it starts with the name of your clone's folder).
- **Cassette files** recorded before the rename have to be pulled or recorded again.
- **The web UI** asks for your key once more.

### Server

#### Added

- Per-project API keys, created with `npm run keys:create`. Every `/v1` route takes `Authorization: Bearer <key>`. (#1)
- `POST /v1/spans`: idempotent ingestion of 1–1000 spans per batch, all or nothing. (#1)
  - A 400 lists `{index, field, message}` for every problem; a retried batch returns `{accepted: 0, duplicates: n}`.
  - `INGEST_MAX_BODY_BYTES` (default 5 MiB, measured after decompression) limits the body; over it is a 413.
- `GET /v1/traces`, with keyset pagination and opaque cursors, and `GET /v1/traces/:traceId`, which returns the span tree plus orphans. Queries are scoped to the key's project: another project's trace and a malformed ID both get the same 404. (#1)
- A per-trace span `sequence` (migration 003). Spans are ordered by `(startTime, sequence, spanId)`, so siblings that start in the same millisecond come back in the order they started. (#2)
- `GET /v1/traces/:traceId?payloads=false` leaves out input, output and attributes and adds `hasInput`, `hasOutput` and `payloadBytes`; `GET /v1/traces/:traceId/spans/:spanId` returns one span in full. (#4)
- `GET /v1/traces` filters: `?status=ok|error` and `?q=` (case-insensitive "name contains"). A cursor used with a different filter is a 400. (#4)
- The server serves the built web UI at its root (`npm run build && npm start`, http://localhost:4000), and every response carries CSP `default-src 'self'`, `nosniff`, `Referrer-Policy: no-referrer` and `X-Frame-Options: DENY`. (#4)
- `GET /v1/traces/:traceId/cassette` returns a trace in the form the SDKs replay from, or 409 `trace_incomplete` / `not_replayable`. (#5)
- Replay lineage: a replay's trace summary has `replayOf`, and `GET /v1/traces?replayOf=<traceId>` lists the replays of a trace. (#5)
- `GET /v1/diff?base=&head=` aligns two traces span by span. Each row has a state (`same`, `changed`, `added`, `removed`, `cached`, `skipped`); the response also has totals, what a replay saved, and the first divergence. (#5)
- `GET /healthz`, a readiness check that pings PostgreSQL and answers 200 or 503. `/health` stays a liveness check that never touches the database; neither needs a key. (#8)
- Self-hosting: a Dockerfile (runs as the non-root user `node`), `docker-compose.full.yml` (publishes the server on 127.0.0.1 only) and `MIGRATE_ON_START`. `npm run keys:create` works inside the container. (#8, #9)
- `POST /otlp/v1/traces`: OTLP/HTTP JSON ingestion with Bearer auth, GenAI semantic conventions and Vercel AI SDK attribute mapping. (#8, #12)
  - Each span is validated on its own; rejected spans are reported in `partialSuccess` and the rest are stored. A full success answers `{}`.
  - Errors (400/401/413/415) are `google.rpc.Status`. OTLP traces cannot be replayed: their cassette request is a 409 `not_replayable`.
- `POST /otlp/v1/traces` also accepts protobuf (`http/protobuf`), which the official Python exporter and most other exporters send by default. The answers are then in protobuf too. (#36)
- Estimated costs: an `llm` span with a model and both token counts but no `costUsd` gets a cost from the built-in list-price table when it is stored, on `/v1/spans` and OTLP. (#17)
  - A reported cost always wins, `0` included. Served and blocked replay steps get no estimate.
  - Cache reads and writes are priced from `gen_ai.usage.cache_read.input_tokens` and `gen_ai.usage.cache_creation.input_tokens`; an unknown model or provider gives no estimate.
- `costSource` (`"reported"` or `"estimated"`) on spans, trace summaries, diff rows, totals, deltas and `saved` (migration 007). There is no backfill: existing rows with a cost read as `"reported"`. (#17)
- `GET /v1/pricing` returns `{ estimating, tableDate, overridesTableDate }`. (#17)
- `REINCARN8_PRICES_FILE` merges a prices file over the built-in table; `REINCARN8_ESTIMATE_COSTS=false` (or `0`) turns estimation off. See `docs/COSTS.md`. (#17)
- Cache writes are priced by lifetime when the span reports the split (Anthropic 5m/1h, OpenAI 30m/12h); otherwise every write pays the longest-lived write price. Prices files accept `cacheWriteShort`. (#20)
- Service tier and speed pricing from `reincarn8.llm.service_tier` and `reincarn8.llm.speed`: OpenAI `priority`/`fast`, `ultrafast` and `flex`, and Anthropic fast mode. A tier or speed with no price gives no estimate. Prices files accept `tiers`. (#20)
- Cache writes on OpenAI models before GPT-5.6 (gpt-5.5, gpt-5.4, gpt-4o and others) are priced at the input rate of the tier the call ran on, as OpenAI bills them. (#20)
- `costNote` on spans (migration 008): why an LLM span that reports token counts got no estimate, one of 11 codes (`no_model`, `no_token_count`, `cache_count_invalid`, `cache_exceeds_input`, `unknown_model`, `tier_invalid`, `tier_unpriced`, `long_context_unpriced`, `cache_read_unpriced`, `cache_write_unpriced`, `too_large`), checked in that order. Set by the server only; null when the span has a cost, for spans not estimated, and when estimation is off. No backfill. See [docs/INGESTION_API.md](docs/INGESTION_API.md#cost-notes). (#22)
- Trace summaries count the LLM calls their cost leaves out: `llmSpanCount`, `unpricedLlmSpanCount` (calls that were made, with token counts and no cost, including those stored before cost notes or with estimation off) and `unpricedCostNote`, the most common reason. Worked out when the trace is read, so older traces have them too, with no schema change. (#24)
- Span outlines (`?payloads=false`) carry `replayMode`, the span's `reincarn8.replay.mode` attribute, so a client can tell a replay's served step from a call that was made. (#26)
- `REINCARN8_RETENTION_DAYS` deletes traces, with their spans, that started more than that many days ago: a minute after the server starts and then hourly. Unset or `0` keeps everything; a bad value stops the server at startup. See `docs/SELF_HOSTING.md`. (#31)
- `npm run traces:prune -- --older-than <days> [--project <id>] [--dry-run]` deletes old traces once, or says what it would delete. (#31)
- `npm run keys:revoke -- --prefix at_XXXXXXXX` revokes an API key, given its first 11 characters. (#45)
- `HOST`: the address the server listens on. (#45)

#### Changed

- A trace's `status` is its root span's status, so an agent that recovered from a failed tool call is `ok`, while `errorCount` still shows the failure. Until the root arrives, the status is `error` if any span received so far failed. (#1)
- **The server listens on `127.0.0.1` by default** when run from source. It used to accept connections from the whole network. Set `HOST=0.0.0.0` to get that back. The Docker image sets it already. (#45)
- Every `/v1` and `/otlp` response has `Cache-Control: no-store`, so browsers and proxies keep no copy of your traces. (#45)
- The legacy DAG executor and the `/runs` API are removed. `/runs` now answers with a JSON 404. (#5)
- Span payloads are stored as `json`, not `jsonb` (migration 006), so a value served in a replay keeps its key order. Rows stored before keep JSONB's order. (#5)
  - The migration rewrites the `spans` table under an exclusive lock: on a large existing table, plan for downtime.
- Span input, output and attributes may nest at most 128 levels, and a span may have at most 256 attributes; past either limit `/v1/spans` answers 400 naming the field, and OTLP rejects only that span. (#9, #12)
- Every setting (`REINCARN8_PRICES_FILE`, `REINCARN8_ESTIMATE_COSTS`, `PORT`, `INGEST_MAX_BODY_BYTES`) is checked before `MIGRATE_ON_START` runs. A bad value prints one line, `Reincarn8 did not start: …`, and exits 1. (#17)
- OTLP spans from `@traceloop/instrumentation-anthropic` 0.23.0–0.27.0 get `inputTokens` = `gen_ai.usage.input_tokens` + cache read + cache write, since that package reports Anthropic's count without the cache. (#20)

#### Fixed

- Deeply nested JSON in a span (for example 100,000 nested arrays) caused a 500 on `/v1/spans` and OTLP; it is now a 400. (#9)
- OTLP spans that name their cache counts or served tier differently were priced as if every prompt token were uncached input. OTLP ingest now copies these to the canonical names when the canonical one is absent (`/v1/spans` stays canonical-only): (#20)
  - `gen_ai.usage.cache_write.input_tokens` and `ai.usage.inputTokenDetails.cacheWriteTokens` → `gen_ai.usage.cache_creation.input_tokens`;
  - `ai.usage.inputTokenDetails.cacheReadTokens` → `gen_ai.usage.cache_read.input_tokens`;
  - `openai.response.service_tier` and `gen_ai.openai.response.service_tier` → `reincarn8.llm.service_tier`.
- The server keeps running when PostgreSQL restarts. It used to exit as soon as a connection closed; now it logs the lost connection and opens a new one, and only requests in progress fail. (#32)
- A corrupt or cut-short compressed body caused a 500 on `/v1/spans` and OTLP; it is now a 400. (#37)
- An OTLP export with far more than 1000 spans held up the whole server for seconds before its 400. The spans are now counted before they are converted. (#37)
- When its port was already in use, the server said it was listening and then exited with code 0. It now says that the port is in use and exits with code 1. (#40)
- **Security:** a client with a valid API key could crash the server with one malformed gzip body on `/v1/spans` or `/otlp/v1/traces`. `body-parser` is updated to 2.4.0 ([GHSA-27r3-jxmh-p828](https://github.com/advisories/GHSA-27r3-jxmh-p828)). (#44)
- Invalid percent-encoding in a path, such as `/v1/traces/%ff`, caused a 500; it is now a 400. (#44)

### Web UI

#### Added

- The trace viewer (`packages/web`): a Connect page that checks the API key and explains a 401, an unreachable server or a URL that is not Reincarn8, and a trace list with status and name filters in the URL, Load more, and a Live toggle that polls every 3 s. (#4)
- Trace detail: "Jump to first error", a virtualized span tree and waterfall (an ARIA tree with keyboard navigation and an orphans section), and a span panel with the error and stack, attributes, input and output. (#4)
- LLM inputs and outputs read as transcripts for OpenAI Chat Completions, Anthropic Messages and OpenAI Responses, with Raw JSON a click away. Payloads are always rendered as text. (#4)
- The API key is kept in `localStorage` and sent only in the `Authorization` header; Disconnect or any 401 removes it. (#4)
- **Replay from here** on every span: a dialog with a ready-to-run `r8.replay` snippet and how many steps would be served. A replay shows a banner linking to its source, and a source lists its replays. (#5)
- A `/diff` page comparing two traces: an aligned span tree, a side-by-side payload diff, and **Jump to first divergence**. (#5)
- Estimated costs are marked `≈` in the trace list, trace stats, span panel, diff totals, diff row panel, the diff's saved sentence and the replay dialog, with a tooltip giving the price date. (#17)
- The span panel says why a span has no estimate ("no list price for the priority tier"), and next to an estimate the tier or speed it was priced at ("≈$0.012 · fast") and the cache writes by lifetime ("writes: 600 × 5m, 400 × 1h"). (#22)
- The trace header says how many LLM calls its cost leaves out ("≈$0.55 · 3 of 27 LLM calls unpriced") and the trace list shows "· 3 unpriced", both with the most common reason on hover. (#24)
- The span tree marks each LLM call the trace's cost leaves out with a muted "no $", its reason on hover and in the row's accessible name, and clicking the header's "· 3 of 27 LLM calls unpriced" selects the first of them in tree order. (#26)
- On the diff page, each side's cost total says how many LLM calls it leaves out ("≈$0.42 · 2 unpriced", the reason on hover), and a replay's saving adds "The totals leave out 3 LLM calls with no price (2 in base, 1 in head)." (#28)

#### Changed

- Costs are shown down to $0.00000001 (the floor was $0.000001). (#17)
- A replay whose source trace is gone says that it may have been deleted. (#31)

#### Fixed

- Connect no longer blames CORS when the served viewer is pointed at another server; it says the CSP blocks it. (#4)
- The replay dialog no longer shows "$0" when a served step recorded no cost. (#6)
- The replay dialog's code snippet fits without a horizontal scroll. (#6)
- The diff page's span-pair panel wraps text at word boundaries: an identifier such as `WeatherTimeoutError:` moves to the next line whole, or splits only at its own boundaries, instead of mid-word. (#18)
- On the trace list, a status clicked right after a search no longer drops the search. (#34)

### TypeScript SDK, CLI and GitHub Action

#### Added

- `@reincarn8/sdk`: `createReincarn8`, `r8.trace`, `r8.span`, `r8.wrap`, span handles (`setAttributes`, `setModel`, `setUsage`, `setOutput`) and `flush` / `shutdown` / `stats`, with background export (batched, gzip, retries) configured from `REINCARN8_API_KEY` and `REINCARN8_BASE_URL`. (#2)
- `wrapOpenAI` and `wrapAnthropic` trace `chat.completions.create` and `messages.create`, streams included; an abandoned stream is marked `reincarn8.stream.incomplete`. (#2)
- `wrapOpenAI` also traces `responses.create`, and `wrapAnthropic` traces `beta.messages.create`, `messages.stream()`, `beta.messages.stream()` and the beta tool runner without `stream: true`. (#3)
- `r8.replay` from a span: recorded `llm`, `tool` and `retrieval` calls before the replay point are served from the recording (OpenAI Chat Completions, Responses and Anthropic Messages, streaming included). (#5)
  - Inputs are matched by a canonical hash and every divergence is reported; after the point, a tool with a new input is blocked unless listed in `liveTools`.
  - Replay mode can throw `ReplaySetupError`, `ReplayDivergenceError` and `ReplayBlockedError`.
- Full replay: `r8.replay` without `fromSpanId`. (#6)
- `r8.record(fn)` returns a run as a cassette, in memory and with no API key. (#6)
- `reincarn8Middleware()` and `traceTools()` for the Vercel AI SDK (ai 7). See [docs/AI_SDK.md](docs/AI_SDK.md). (#6)
- `@reincarn8/sdk/testing`: `cassetteTest`, `loadCassette`, `saveCassette` and `CassetteTestError`, which turn traces into tests. See [docs/TESTING.md](docs/TESTING.md). (#6)
- Every `ReplayDivergence` has a `region`: `"before"`, `"point"` or `"after"`. (#6)
- `@reincarn8/cli`, a new package with the bin `reincarn8` and no dependencies: (#6)
  - `reincarn8 pull <traceId>` downloads a cassette;
  - `reincarn8 inspect <file>` prints its span tree.
- `actions/replay-tests`, a GitHub Action that runs cassette tests with `REINCARN8_RECORD=none`, writes a job summary and uploads the reports. (#6)
- `@reincarn8/sdk` and `@reincarn8/cli` are MIT licensed. (#6)
- OpenAI cached prompt tokens are recorded as `gen_ai.usage.cache_read.input_tokens` (Chat Completions, streamed or not, and the Responses API), and the AI SDK integration records `gen_ai.usage.cache_read.input_tokens` and `gen_ai.usage.cache_creation.input_tokens`. A served call returns the recorded counts to the application. (#16)
- The OpenAI and Anthropic wrappers record how a call was served: (#19)
  - `gen_ai.usage.cache_creation.input_tokens`, now also for OpenAI;
  - `openai.usage.cache_creation.ttl_30m_input_tokens` / `ttl_12h_input_tokens` and `anthropic.usage.cache_creation.ephemeral_5m_input_tokens` / `ephemeral_1h_input_tokens`;
  - `reincarn8.llm.service_tier` (the tier the response reports, never `"auto"`) and `reincarn8.llm.speed` (Anthropic).

#### Changed

- The SDK and the CLI use the server at `http://127.0.0.1:4000` by default, not `http://localhost:4000`, like the Python SDK. `localhost` can resolve to `::1` first, and the server listens on IPv4 only by default. (#47)
- `ReplayOptions.fromSpanId` is optional. Leaving it out replays the whole run. (#6)
  - **Type change:** `ReplayResult.fromSpanId` is now `string | null`, and `ReplayResult.reachedReplayPoint` is `boolean | null`. Both are `null` for a full replay.
  - Code that reads either field as a non-null value needs a check.
- A wrapped LLM call's span ends when the caller reads the result (`await` or `.withResponse()`), not when the response arrives; a call whose result is never read sends no span. (#3)
- An error span whose error has the inherited `name` `"Error"` records the error's class name instead. (#3)
- A payload over `maxPayloadBytes` records a `sha256` of the whole value in its truncation marker (for values up to 8 × `maxPayloadBytes`), and a span whose output was set with `span.setOutput()` records `reincarn8.output.source: "set_output"`. (#5)
- A streamed Anthropic tool call's input JSON is replayed as the exact text the model sent. (#6)
- When the span queue is full, the oldest queued span is dropped to make room for the new one (it was the new one). (#9)
- A full queue is reported as `queue_full` once each time it fills, to every logger, and again only after a flush leaves it below `maxQueueSize`. A custom `logger` got a call for every dropped span: 49,800 calls when 30,000 traces met a server that was down. `stats().droppedSpans` still counts each one. (#12)
- At exit, with the server unreachable, the process no longer waits for every batch's retries: the `beforeExit` flush tries once, then drops and counts the queued spans, with one warning. A process with 2,000 spans queued took 27 s to exit; it now exits within a few seconds. (#9)
- A span exports at most 224 of its own attributes, the first ones set. It records how many it left out in `reincarn8.dropped_attributes`, since the server takes 256 keys per span. (#9)
- Binary data is recorded as `"[Binary N bytes sha256:<64 hex>]"`, with the SHA-256 of its bytes, in both the TypeScript and the Python SDK. Before, two different binaries of the same length were recorded alike (`"[Binary N bytes]"`), so their inputs hashed equal and a replay could serve the wrong call. (#10)
  - Recordings with the old marker still replay without `input_mismatch`: their binaries are compared by length only. See [docs/REPLAY.md](docs/REPLAY.md).
  - Inputs with binary data now hash differently, so a span's input hash differs from one recorded before.

#### Fixed

- A wrapped client broke `.asResponse()` followed by `response.json()`, and OpenAI's `chat.completions.parse()` and `responses.parse()` (`Body is unusable`); `responses.stream()` sent no span. (#3)
- An OpenAI stream split with `tee()` lost its span. (#3)
- In a streamed Anthropic response, a `message_delta` that carried `input_tokens` erased the earlier cache-creation count when it sent `cache_creation_input_tokens` as `null`. (#19)
- `npx reincarn8` failed in a clone, even after `npm run build`, because npm does not link a command whose file is missing at install. The command is now a committed file that loads the built CLI. (#30)
- Error messages from `r8.replay` and `r8.record` called them `at.replay` and `at.record`, the name before the rename. (#43)

### Examples and docs

#### Added

- `docs/VISION.md`, `docs/INGESTION_API.md`, `examples/trace.json`, a README quickstart and a `docker-compose.yml` running PostgreSQL 16. (#1)
- `examples/basic-agent` (`npm run example`), a traced weather agent. (#2)
- `npm run replay -w examples/basic-agent -- <traceId> [spanId]` replays the example agent with a fixed weather API, and `docs/REPLAY.md` documents replay. (#5)
- In the repository, not published: (#6)
  - `examples/study-agent`, an AI SDK agent;
  - CI on Ubuntu and Windows.
- `docs/SELF_HOSTING.md` (with reverse-proxy and backup instructions), `docs/OTLP.md`, a 60-second quickstart against the Docker stack, and a CI badge in the README. (#8)
- Release automation: `.github/workflows/release.yml` publishes `@reincarn8/sdk` and `@reincarn8/cli` from a `v*` tag by trusted publishing, after a required reviewer approves in the `npm` environment; one-time steps are in `docs/RELEASING.md`. (#9, #12)
- `.github/workflows/release-python.yml` publishes the Python SDK from a `python-v*` tag to TestPyPI, then PyPI, by trusted publishing; steps are in `python/RELEASING.md`. (#11)
- `examples/python-weather-agent`, the Python twin of `examples/basic-agent`, with `main.py`, `replay.py` and an offline cassette test. (#14)
- A `## Python` section in the root README and an Install section in `python/README.md`. (#14)
- `npm run demo:capture` regenerates the README screenshots and a new hero GIF (`docs/screenshots/demo.gif`). `REINCARN8_CAPTURE_CHROMIUM` points it at another Chromium build. (#15, #18)
- `docs/COSTS.md`: how costs are estimated, the price sources and date, overrides, service tiers and the limits. (#17, #20)
- `examples/python-openai-agents`, an OpenAI Agents SDK weather agent: `main.py` records a run in which the tool times out once, `replay.py <trace_id>` replays it from the failed tool call with the tool fixed and prints the diff link, and a committed cassette test replays it offline. It runs on a scripted fake model, with no network and no OpenAI key, and pins `openai-agents` 0.27.0 and `openai` 3.69.0. (#29)

#### Changed

- The examples and docs call the API at `http://127.0.0.1:4000`, not `localhost`, which costs Python about 2 seconds a request on Windows. Links to the web UI still say `localhost`, because a browser keeps the API key for each address separately. (#46)
- The Node.js floor is `^20.19.0 || >=22.12.0`, which the web tooling needs. (#4)

#### Fixed

- `docs/RELEASING.md` did not say to allow `npm publish` for the trusted publisher, which npm now leaves off by default. The npm release can be re-run when only one of the two packages was published, and the Python release runs the tests first. (#49)
- Two Python blocks in `python/README.md` did not run: "LLM wrappers" did not import `OpenAI` and `Anthropic`, and "Replay" passed placeholder IDs that `r8.replay` rejects. (#14)
- `main.py` in the Python example printed `python replay.py <id>`; it now prints the interpreter that ran it, so the hint uses the venv's Python. (#21)
- The replay scripts in both examples printed a fixed "served from recording (0 ms, $0)"; they now print the served step's real duration. (#21)
- The command `npm run example` prints to fetch its trace failed in PowerShell; on Windows it is now `curl.exe` with `$env:REINCARN8_API_KEY`. (#30)
- The README has PowerShell forms of the `POSTGRES_PORT` and `TEST_DATABASE_URL` commands, and says that `npx reincarn8` needs a build in a clone. (#30)
- `npm install` no longer changes `package-lock.json` in a fresh clone. (#35)
- `npm run build` with `REINCARN8_API_KEY` set sent three traces named `smoke` to the server. It now sends nothing. (#42)
- The docs say that `reincarn8 pull` reads `REINCARN8_API_KEY` from the shell, not from `.env`. (#35)
- The Python examples' install steps say to run them from the repository root. (#35)
- The README says to stop the Docker server and clear its API key before running from source. Otherwise the two servers share a port, and the old key is used instead of the one in `.env`. (#40)
- The quick start in `python/README.md` says what it needs: a server and its key, the `openai` package and an OpenAI key. (#40)

## [python-v0.1.0] - YYYY-MM-DD

The first release. It includes the rename from AgentTrace, described under 0.2.0.

### Python SDK

#### Added

- A Python SDK in `python/` (package `reincarn8`, Python 3.10+, no runtime dependencies) with the TypeScript SDK's wire format, reserved attributes, truncation marker and replay semantics: `Reincarn8`, and `trace` / `span` / `wrap` as context managers and decorators, sync and async. (#7)
- `wrap_openai` (chat.completions, responses) and `wrap_anthropic` (messages), sync and async, streaming included. (#7)
- `r8.replay`, `r8.areplay` and `r8.record`; `r8.record(fn)` works with no server and returns `RecordResult(cassette, trace_id, outcome)`. (#7)
- `reincarn8.testing`: `cassette_test`, `acassette_test` and the `reincarn8_cassette` pytest fixture, controlled by `REINCARN8_RECORD` (`none`, the default, `missing` or `all`) and `REINCARN8_REPORT_DIR`. (#7)
- Package metadata for PyPI: MIT license, classifiers, project URLs, and a typed wheel (`py.typed`). (#11)
- OpenAI cached prompt tokens are recorded as `gen_ai.usage.cache_read.input_tokens`, and a served call returns them to the application. (#16)
- The same served-call attributes as the TypeScript SDK: cache-write totals and TTL split, `reincarn8.llm.service_tier` and `reincarn8.llm.speed`. (#19)
- The OpenAI Agents SDK (`openai-agents`): a run over a `wrap_openai`-wrapped `AsyncOpenAI` records an `llm` span per model call, with `Runner.run` and `Runner.run_streamed`, and function tools under `@r8.wrap` record `tool` spans; `r8.replay`, `r8.record` and `acassette_test` work on the run. See the "OpenAI Agents SDK" section of `python/README.md`. (#25)
- `python -m reincarn8 pull <traceId> [-o <file>]` and `python -m reincarn8 inspect <file>`: the TypeScript CLI's commands, with the same flags, messages, exit codes and output (a pulled cassette is byte for byte the file `@reincarn8/cli` writes), and no dependencies. See the "Command line" section of `python/README.md`. (#27)

#### Changed

- Binary data is recorded as `"[Binary N bytes sha256:<64 hex>]"`, as in the TypeScript SDK; recordings with the old marker still replay. (#10)
- A span exports at most 224 of its own attributes and records how many it left out in `reincarn8.dropped_attributes`. Before, a span with more than 256 attributes made the server reject its whole batch. (#13)
- When the queue is full, the oldest queued span is dropped (it was the new one), and `queue_full` is reported once per episode, until the queue has emptied again. (#13)
- At interpreter exit, each pending batch is tried once; when one cannot be sent, the rest of the queue is dropped with one `export_failed` report. A plain `shutdown()` keeps its retries. (#13)
- The sdist no longer ships `tests/` or `examples/`. (#11, #14)
- Transport options (`extra_headers`, `extra_query`, `timeout`) are no longer part of a call's recorded input, matching the TypeScript SDK, so a header such as the OpenAI Agents SDK's versioned `User-Agent` no longer changes the input hash. `extra_body` is still recorded. Recordings made with `extra_headers` before this replay with `input_mismatch`. (#25)
- The default server URL is `http://127.0.0.1:4000`; it was `http://localhost:4000`. On Windows, each request to a server in Docker through `localhost` took about 2 seconds longer. `REINCARN8_BASE_URL` is still used as given. (#30)

#### Fixed

- A call made through `with_raw_response` or `with_streaming_response` recorded the raw HTTP response as its output, with no tokens, and a replay handed back the served value where a raw response was expected. The span now reads the value `parse()` returns, and a served call returns a stand-in whose `parse()` gives the served value. (#25)
