# Changelog

## Unreleased

### Added

- `@agenttrace/sdk`:
  - `agentTraceMiddleware()` and `traceTools()` for the Vercel AI SDK (ai 7). See [docs/AI_SDK.md](docs/AI_SDK.md).
  - Full replay: `at.replay` without `fromSpanId`.
  - `at.record(fn)` returns a run as a cassette, in memory and with no API key.
- `@agenttrace/sdk/testing`: `cassetteTest`, `loadCassette`, `saveCassette` and `CassetteTestError`, which turn traces into tests. See [docs/TESTING.md](docs/TESTING.md).
- Every `ReplayDivergence` has a `region`: `"before"`, `"point"` or `"after"`.

### Changed

- `ReplayOptions.fromSpanId` is optional. Leaving it out replays the whole run.
  - **Type change:** `ReplayResult.fromSpanId` is now `string | null`, and `ReplayResult.reachedReplayPoint` is `boolean | null`. Both are `null` for a full replay.
  - Code that reads either field as a non-null value needs a check.
- A streamed Anthropic tool call's input JSON is replayed as the exact text the model sent.

### Fixed

- The replay dialog no longer shows "$0" when a served step recorded no cost.
- The replay dialog's code snippet fits without a horizontal scroll.
