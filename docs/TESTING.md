# Traces as tests

Record a run of your agent once into a cassette file, and commit it. Every
test run then replays the cassette offline and fails when the agent no
longer does what it did:
- **No model calls are made:** every LLM call, tool and retrieval is served
  from the recording.
- **No API key or server is needed.**
- **Your own code runs again:** the agent and function spans run live.

## The workflow

```ts
import { createAgentTrace } from "@agenttrace/sdk";
import { cassetteTest } from "@agenttrace/sdk/testing";

test("the weather agent", async () => {
  const at = createAgentTrace({ enabled: false }); // no key, nothing sent
  const { value } = await cassetteTest({
    agentTrace: at,
    cassette: "test/cassettes/weather.cassette.json",
    run: () => runAgent(at, "Do I need an umbrella in Oslo?"),
  });
  assert.match(value.answer, /umbrella/);
});
```

1. **Record once.** Run the test with `AGENTTRACE_RECORD=missing`. The run
   is live: it calls your real model and tools. Its first trace is written
   to the cassette file.
2. **Commit the cassette.**
3. **Test.** Every later run, in CI too, replays the cassette offline. It
   fails with a `CassetteTestError` that lists every difference:
   - **A divergence before the replay point:**
     - a call whose input changed (`input_mismatch`, naming the span);
     - a call the recording does not have (`unexpected_call`);
     - a recorded call the run no longer makes (`missing_call`).
   - **Another outcome:** the recorded root span succeeded and the replayed
     one failed, or the other way round, or the two failed with another
     error name or message.
   - **Another output:** the root span's output differs, compared as
     canonical JSON and shown as a line diff. Turn this off with
     `compareOutput: false`.
4. **After an intended change, record again.** Use `AGENTTRACE_RECORD=all`,
   then review the cassette's diff like code.

A divergence stops the run at the call that diverged. That call never runs
live, so a failing test stays offline.

`cassetteTest` is a plain async function that throws. It works the same
under `node:test`, vitest and jest. When the cassette passes, it resolves to
`{ value, replay, recorded }`, or throws what `run` threw, as `run` would.

## Record modes

| `record` (or `AGENTTRACE_RECORD`) | Cassette file exists | Cassette file missing |
| --- | --- | --- |
| `none` (default) | replay | fail: record it first |
| `missing` | replay | record |
| `all` | record, overwrite | record |

- The `record` option wins over the environment variable. Leave it out of
  your tests, so that one command re-records them all.
- `fromSpanId` replays from one span instead of the whole run. That span
  and what follows run live. Use `liveTools` to allow tools to run after it.

## Scripts that work in PowerShell and on Linux

`VAR=1 command` works in POSIX shells only. To set the variable from an npm
script, use a node launcher, as this repository's
[`scripts/with-env.mjs`](../scripts/with-env.mjs) does:

```json
{
  "scripts": {
    "test": "tsx --test test/*.test.ts",
    "record": "node scripts/with-env.mjs AGENTTRACE_RECORD=all -- tsx --test test/agent.cassette.test.ts"
  }
}
```

In a shell, `$env:AGENTTRACE_RECORD = "all"` (PowerShell) or
`export AGENTTRACE_RECORD=all` (bash) does the same.

## Reports for CI

With `AGENTTRACE_REPORT_DIR` set, each `cassetteTest` writes
`<dir>/<name>.json`. The file has:
- the test's `name` and `cassette` path;
- its `status`: `passed`, `failed` or `recorded`;
- `durationMs`;
- the `calls` that were cached, live or blocked;
- the `divergences`;
- the first `failure` message.

The [replay-tests action](../actions/replay-tests) turns these files into a
job summary.

## Other helpers

| | |
| --- | --- |
| `at.record(fn)` | Runs `fn` live and resolves to `{ cassette, traceId, outcome }` once every span of its first trace has ended. The cassette is the one the server's `GET /v1/traces/:traceId/cassette` returns for the same trace, apart from `exportedAt`; a contract test checks this against the server. Needs no API key. |
| `at.replay({ cassette })` | Without `fromSpanId`, replays the whole run: every divergence has region `before`, and `fromSpanId` and `reachedReplayPoint` are `null`. |
| `loadCassette(path)` | Reads and validates a cassette file. Throws `ReplaySetupError` `invalid_cassette`. |
| `saveCassette(path, cassette)` | Writes pretty JSON with LF line endings and a final newline, and creates the directory. |

This repository marks `*.cassette.json` as `text eol=lf` in
`.gitattributes`, so a cassette is byte-identical on every OS.

## Secrets

A cassette holds everything the trace recorded:
- every prompt;
- every tool input and output;
- every model response.

Before you commit one, read it as you would read code:
- Record with test accounts and data only.
- Keep API keys out of tool inputs.
- If there is something to hide, record with `captureContent: false`.
  The cassette then has no payloads, and the output check is skipped.

Headers are never recorded.
