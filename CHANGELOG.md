# Changelog

Versions of the published packages, `@agenttrace/sdk` and `@agenttrace/cli`.
The server and the web UI are not published; they ship from this repository.

## 0.2.0 (not yet published)

### Added

- `@agenttrace/sdk`:
  - `agentTraceMiddleware()` and `traceTools()` for the Vercel AI SDK (ai 7). See [docs/AI_SDK.md](docs/AI_SDK.md).
  - Full replay: `at.replay` without `fromSpanId`.
  - `at.record(fn)` returns a run as a cassette, in memory and with no API key.
- `@agenttrace/sdk/testing`: `cassetteTest`, `loadCassette`, `saveCassette` and `CassetteTestError`, which turn traces into tests. See [docs/TESTING.md](docs/TESTING.md).
- Every `ReplayDivergence` has a `region`: `"before"`, `"point"` or `"after"`.
- `@agenttrace/cli`, a new package with the bin `agenttrace` and no dependencies:
  - `agenttrace pull <traceId>` downloads a cassette;
  - `agenttrace inspect <file>` prints its span tree.
- `actions/replay-tests`, a GitHub Action that:
  - runs cassette tests with `AGENTTRACE_RECORD=none`;
  - writes a job summary;
  - uploads the reports.
- In the repository, not published:
  - `examples/study-agent`, an AI SDK agent;
  - CI on Ubuntu and Windows.
- Both packages are MIT licensed.

### Changed

- `ReplayOptions.fromSpanId` is optional. Leaving it out replays the whole run.
  - **Type change:** `ReplayResult.fromSpanId` is now `string | null`, and `ReplayResult.reachedReplayPoint` is `boolean | null`. Both are `null` for a full replay.
  - Code that reads either field as a non-null value needs a check.
- A streamed Anthropic tool call's input JSON is replayed as the exact text the model sent.
- When the span queue is full, the oldest queued span is dropped to make room for the new one (it was the new one).
- A full queue is reported as `queue_full` once each time it fills, to every logger, and again only after a flush leaves it below `maxQueueSize`. A custom `logger` got a call for every dropped span: 49,800 calls when 30,000 traces met a server that was down. `stats().droppedSpans` still counts each one.
- At exit, with the server unreachable, the process no longer waits for every batch's retries: the `beforeExit` flush tries once, then drops and counts the queued spans, with one warning. A process with 2,000 spans queued took 27 s to exit; it now exits within a few seconds.
- A span exports at most 224 of its own attributes, the first ones set. It records how many it left out in `agenttrace.dropped_attributes`, since the server takes 256 keys per span.
- Binary data is recorded as `"[Binary N bytes sha256:<64 hex>]"`, with the SHA-256 of its bytes, in both the
  TypeScript and the Python SDK. Before, two different binaries of the same length were recorded alike
  (`"[Binary N bytes]"`), so their inputs hashed equal and a replay could serve the wrong call.
  - Recordings with the old marker still replay without `input_mismatch`: their binaries are compared by length
    only. See [docs/REPLAY.md](docs/REPLAY.md).
  - Inputs with binary data now hash differently, so a span's input hash differs from one recorded before.

### Fixed

- The replay dialog no longer shows "$0" when a served step recorded no cost.
- The replay dialog's code snippet fits without a horizontal scroll.

## 0.1.0

The first version of `@agenttrace/sdk`, used from this repository only and never published:
- `createAgentTrace`, `at.trace`, `at.span`, `at.wrap`;
- `wrapOpenAI`, `wrapAnthropic`;
- background export;
- `at.replay` from a span.
