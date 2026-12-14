# Replay from any step

Pick a span in a recorded trace and run your agent again from there:

- every LLM, tool and retrieval call **before** that span is served from the
  recording: no network, no tokens, $0;
- that span and everything **after** it run live;
- the new run is recorded as a trace linked to the one it replays, and the
  viewer compares the two, span by span.

So a run that broke at step 7 can be re-run from step 7, with a fix, as
often as needed, without paying for steps 1 to 6 again and without them
behaving differently this time.

```ts
import { createAgentTrace } from "@agenttrace/sdk";

const at = createAgentTrace();

const result = await at.replay(
  { sourceTraceId: "4bf92f3577b34da6a3ce929d0e0e4736", fromSpanId: "a1b2c3d4e5f60718" },
  () => runMyAgent(question), // call your agent's entry point, as in production
);
await at.flush();

console.log(result.traceId, result.divergences);
```

The trace viewer gives you this snippet, with both IDs filled in, under
**Replay from here** on any span. It also says how many steps, tokens and
dollars will be served from the recording.

## Try it with the example agent

The example agent's weather API times out on its first call. Record a run,
then replay it from the failed `get_weather` call with the API fixed:

```bash
npm run example                                   # prints the trace ID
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

The first LLM call came from the recording. `get_weather` ran live and
succeeded, so the agent did not retry, and the retry the recording has is
reported as a `missing_call` changed after the replay point: expected, so it
is listed apart from the divergences that would fail a test. The diff page shows the same: the first LLM call
served, `get_weather` changed from error to ok (the first divergence), the
retry only in the recording.

Pass a span ID as the second argument to replay from another step. The
script is [examples/basic-agent/src/replay.ts](../examples/basic-agent/src/replay.ts).

## Concepts

**Recording.** Any trace the SDK recorded. `at.replay` downloads it as a
*cassette* from `GET /v1/traces/:traceId/cassette`: every span with its
input, output, error and `sequence` (the order spans started).

**Replay point.** The span you replay from, `fromSpanId`. It splits the
recording into regions:

| Region | Spans | What happens |
| --- | --- | --- |
| Before | Spans that started before the point, other than its ancestors | `llm`, `tool` and `retrieval` calls are served: their function is not called, and they return (or throw) what they did in the recording. `agent` and `function` spans run again, so the code inside them reaches the calls to serve |
| The point and its ancestors | The point, and the spans it runs inside | Run live |
| After | Spans that started after the point | Run live. A `tool` passes the side-effect gate first (below) |

`SpanOptions.replay` and `WrapOptions.replay` override the default for one
span: `"cache"` serves it, `"rerun"` runs it again.

**Matching.** Each call your code makes during the replay is matched to a
recorded span: one with the same kind and name, under the recorded span its
parent was matched to. Among those, the first one not yet used whose input
is equal wins; if none has an equal input, the first one not yet used, and
that is an `input_mismatch`. Calls run in parallel with the same name are
told apart by their inputs.

Inputs are equal when the SHA-256 of their canonical JSON is: the value as
the recorder serializes it (the same conversion of Dates, Maps, cycles and
so on), keys sorted. Key order, number formatting and how PostgreSQL stores
the value do not matter. A recorded input that was cut by `maxPayloadBytes`
carries the hash of its whole value, so it is still compared, up to 8 times
`maxPayloadBytes`.

Binary data (a `Buffer`, typed array or `ArrayBuffer`; Python `bytes`,
`bytearray` or `memoryview`) is recorded as
`"[Binary N bytes sha256:<64 hex>]"`, the SHA-256 of its raw bytes, the same
text in both SDKs. Two binaries of the same length are different inputs.
Recordings made before the hash hold `"[Binary N bytes]"`. Such a
recording still replays without `input_mismatch`: a live input also matches
when it is equal with each of its binaries cut back to that older form, so
its binaries are compared by length only.

**Divergences.** Where the replay did not follow the recording:

| Kind | Meaning |
| --- | --- |
| `input_mismatch` | A call matched a recorded one by kind and name, with another input |
| `unexpected_call` | Before the point, a call with no recorded counterpart |
| `name_mismatch` | The replay's root span has another name than the recorded root |
| `unexpected_trace` | A second root span (trace) started inside the replayed function. It is recorded as a normal trace |
| `missing_call` | A recorded call the replay never made (only the topmost: not its children, and never the point itself) |
| `replay_point_not_reached` | The replayed function finished without reaching the point |

Every divergence has a `region`, which says whether it matters:

| Region | When | Meaning |
| --- | --- | --- |
| `before` | Before the replay point started | The run no longer does what the recording did, so the recording cannot stand in for it. With `onDivergence: "error"` (the default) the call throws `ReplayDivergenceError`; with `"live"` it runs live and the replay goes on |
| `point` | At the replay point | Its input changed (it still runs live), or the replay never reached it (`replay_point_not_reached`) |
| `after` | Once the replay point started | Expected: that part runs live, and replaying is how you find out it goes another way. Only reported, never thrown. A retry the recording needed and the replay no longer makes is a `missing_call` here |

The region is decided by when the divergence happened, not by where the
matched span was recorded. A `missing_call` has no live call, so it takes
the region of the recorded span: `after` when it was recorded after the
point, `before` otherwise. A test that replays a recording should fail on
`before` and `point` divergences only.

**The side-effect gate.** After the point, a `tool` call with an input the
recording does not have would do something new: send another email, charge
another card. It throws `ReplayBlockedError` instead, unless the tool is in
`liveTools`. A tool not in `liveTools` whose input equals its recording is
served instead of run again. `llm`, `retrieval`, `agent` and `function`
spans are not gated.

**The replay trace.** The replay is recorded like any run, with these
attributes:

- on its root span, `agenttrace.replay.source_trace_id` and
  `agenttrace.replay.from_span_id`, from which the server links it to its
  source (`GET /v1/traces?replayOf=`);
- on every span, `agenttrace.replay.mode` (`cached`, `live` or `blocked`),
  `agenttrace.replay.source_span_id` when it was matched, and
  `agenttrace.replay.divergence` when it diverged.

A served span records the recorded output and model, and no token usage or
cost: the replay trace's totals are what the replay itself spent. The diff
reports what the served steps cost in the recording as "saved".

**The diff.** `GET /v1/diff?base=<source>&head=<replay>`, shown at
`/diff?base=&head=` in the viewer, aligns the two traces span by span.
For a replay, spans are paired through `agenttrace.replay.source_span_id`;
for two unrelated traces, by their place in the tree (kind, name and order
among siblings). Each row is `same`, `changed` (with the fields that differ:
name, status, error, input, output, model), `added` (only in the head),
`removed` (only in the base), `cached` (served from the recording) or
`skipped` (recorded under a span that was served, so never reached). The
first divergence is the earliest changed, added or removed row with no
differing row below it: the deepest place the runs first went apart.

## What can be replayed

- **A trace recorded by the SDK**, once its root span has arrived. Spans
  sent without a `sequence` (by plain HTTP, or before sequences existed)
  make the cassette answer 409 and `at.replay` fail with `not_replayable`.
- **From any span** under the trace's first root. A span whose parent never
  arrived cannot be reached.
- **When every call to serve has a usable recording.** Checked before your
  function runs, so a replay never fails halfway for want of one. A call
  before the point can be served if:
  - its output is the function's return value: a span whose output was set
    with `span.setOutput()` cannot be served, since what the caller received
    was not recorded (`agenttrace.output.source` is `set_output`);
  - its output was not cut by `maxPayloadBytes`;
  - content was captured (`captureContent` was not off).

  A call that failed in the recording can always be served: it throws again.
  Otherwise `at.replay` rejects with `not_replayable` and lists the spans.

## Limitations

- **A cached span's effect on the program must flow through its return
  value.** A served call is not run: whatever else it did does not happen.
  If a tool writes a file, fills a cache, mutates an argument, sets a
  variable or emits an event, and later code depends on that, the replay
  goes another way than the recording. Return what the rest of the program
  needs.
- **Side-effecting functions must be wrapped as kind `"tool"`.** Only tools
  are gated after the point, and only `llm`, `tool` and `retrieval` are
  served before it. A function that sends email wrapped as `"function"`
  runs again before the point, and sends it again.
- **Code that runs again must be deterministic.** `agent` and `function`
  spans before the point run again. If they use the clock, random numbers or
  fresh IDs to build a call's input, that input differs from the recording
  (`input_mismatch`). Get such values from a wrapped tool, so they are
  served.
- **Only the first root trace is replayed.** A second trace started inside
  the replayed function is recorded as a normal trace and reported as
  `unexpected_trace`. Replays do not nest.
- **Inputs are compared only when they can be.** With `captureContent: false`,
  or a recorded input larger than 8 times `maxPayloadBytes`, calls are
  matched by kind and name alone, and `result.inputsVerified` is false.
- **A served stream arrives in fewer, larger pieces.** It is rebuilt from
  the recorded response, not from the chunks the provider sent, so each
  piece of text or JSON comes in one event:
  - Anthropic: each content block's text, thinking or tool-input JSON is a
    single `content_block_delta` (a thinking block also gets its
    `signature_delta`).
  - OpenAI Chat Completions: per choice, one chunk carries the role and the
    whole content, and one more carries every tool call whole, with its
    `id`, `name` and full `arguments` string; then the finish reason, and
    a usage chunk if the request asked for one. Arguments the model streamed
    in many pieces arrive as one string, the pieces joined.
  - OpenAI Responses: each text part, and each function call's arguments, is
    a single `.delta` event, followed by its `.done` event.

  Code that counts delta events or chunks, or shows progress per chunk, sees
  fewer than in the recording. What they add up to is the same: the joined
  text, the joined `partial_json` (byte for byte; see
  [provider fidelity](#json-return-values-and-provider-fidelity)), the
  joined `arguments` string, and what `finalMessage()`,
  `finalChatCompletion()` and `finalResponse()` return.
- **Recordings stored before migration 006** keep objects' keys in the order
  PostgreSQL's JSONB put them in (shorter keys first). See below.

## JSON return values and provider fidelity

A served call returns the recorded JSON: what the recorder made of the
return value, read back with `JSON.parse`.

- **Kept:** strings, numbers, booleans, null, arrays, plain objects, and the
  order of object keys.
- **Changed:**
  - a `Date` comes back as its ISO string;
  - a `Map` as an object of its entries, a `Set` as an array;
  - a class instance as a plain object of its own enumerable properties,
    without its prototype or methods (a `toJSON` is honored);
  - a `BigInt` as a string; `NaN` and `Infinity` as `null`; `-0` as `0`;
  - binary data (Buffer, typed arrays) as a marker string, not its bytes;
  - a cycle as the string `"[Circular]"`;
  - NUL characters and unpaired surrogates as U+FFFD, since PostgreSQL
    cannot store them.
- **Dropped:** `undefined` properties, functions and symbols.

So code after a served call should treat its result as data. A served
function that returned a Date or a class instance gives the program a string
or a plain object, and the program may behave differently.

A call that failed in the recording throws an `Error` whose `name`,
`message` and `stack` are the recorded ones. It is not an instance of the
original class: catch it by `error.name`, not `instanceof`. It has
`agenttraceReplayed: true`.

**LLM calls** traced with `wrapOpenAI` and `wrapAnthropic` are served as
responses rebuilt from the recording:

- OpenAI Chat Completions: a `chat.completion` with the recorded messages,
  finish reasons, usage, model and response ID (`created` is the recorded
  start time, `logprobs` is null). A streamed call yields chunks rebuilt
  from it: per choice, its role and content, its tool calls whole, its
  finish reason, and a usage chunk when the request asked for one.
- OpenAI Responses: the recorded response, or its output items and usage;
  a recorded `failed` response is thrown as an error. Streams are rebuilt
  as events.
- Anthropic Messages: a `Message` with the recorded content blocks, stop
  reason and usage; streams are rebuilt as `message_start`, content block
  and `message_stop` events. A tool call's `input_json_delta` carries the
  input JSON text exactly as the model streamed it (spacing, `1.0`, key
  order), in one piece, so code that keeps the streamed text gets the same
  bytes. The SDK records that text next to the parsed `input`, under the
  reserved key `agenttrace.input_json`, and never hands that key to your
  code. A call recorded without streaming, or by an SDK from before this
  key, has no such text: its input is written out with `JSON.stringify`.
- The recorded model is kept, even if the request now names another.
- The promise has `withResponse()`, with `response: null`. `asResponse()`
  rejects, and a served stream has no `tee()` or `toReadableStream()`: read
  it with `for await`. There was no HTTP call to describe.

Fields the recording did not keep (headers, `system_fingerprint`, request
IDs, rate-limit information) are absent.

## API

### at.replay(options, fn)

```ts
at.replay<T>(options: ReplayOptions, fn: () => T | Promise<T>): Promise<ReplayResult<Awaited<T>>>
```

Runs `fn` as a replay. `fn` should call your agent the way production does:
the replay recognizes calls by the spans they open. It runs outside any
span of the caller. `at.replay` rejects only with `ReplaySetupError`, before
`fn` runs; what `fn` returns or throws is in `result.outcome`.

Spans are sent as for any run; call `at.flush()` (or `at.shutdown()` before
exiting) before opening the replay in the viewer.

### Full replay

Without `fromSpanId`, the whole run is replayed:
- every matched `llm`, `tool` and `retrieval` call is served from the recording;
- `agent` and `function` spans run again;
- the result's `fromSpanId` and `reachedReplayPoint` are `null`.

There is no replay point, so every divergence has region `before`. With
the default `onDivergence: "error"`, a divergence throws at the call that
diverged. This is the replay that [traces as tests](TESTING.md) use.

### ReplayOptions

| Option | Type | Meaning |
| --- | --- | --- |
| `sourceTraceId` | string | The recorded trace, downloaded from the server. Give this or `cassette` |
| `cassette` | `Cassette` | The recording itself (`GET /v1/traces/:traceId/cassette`), to replay without a server. Works with the SDK disabled |
| `fromSpanId` | string | The span to replay from. Leave it out for a full replay (below) |
| `liveTools` | `"all"` or `string[]` | Tools allowed to run live after the point with a new input. Default: none |
| `onDivergence` | `"error"` or `"live"` | What a divergence before the point does. Default `"error"` |

### ReplayResult

| Field | Meaning |
| --- | --- |
| `traceId` | The replay trace: the first root span `fn` started. All zeros if it started none |
| `sourceTraceId`, `fromSpanId` | As given; `fromSpanId` is `null` for a full replay |
| `outcome` | `{ ok: true, value }` or `{ ok: false, error }`: what `fn` returned or threw |
| `reachedReplayPoint` | Whether the point ran; `null` for a full replay |
| `inputsVerified` | False when some call was matched by kind and name alone |
| `divergences` | `ReplayDivergence[]`: `kind`, `region` (`"before"`, `"point"` or `"after"`), `name`, `spanKind`, `spanId?` (in the replay), `sourceSpanId?` (in the recording), `message` |
| `calls` | `{ cached, live, blocked }`: spans of the replay trace by mode |
| `steps` | `ReplayStep[]`, in the order they started: `spanId`, `parentSpanId`, `sourceSpanId`, `name`, `kind`, `mode`, `status`, `durationMs` |

### Errors

| Error | When |
| --- | --- |
| `ReplaySetupError` | `at.replay` could not start. `code` says why (below); for `not_replayable`, `spanIds` lists the spans that cannot be served |
| `ReplayDivergenceError` | Thrown at a call before the point that differs from the recording, with `onDivergence: "error"`. `divergence` describes it |
| `ReplayBlockedError` | Thrown at a tool call after the point with a new input, when the tool is not in `liveTools`. `toolName` names it |

| `ReplaySetupError.code` | Meaning |
| --- | --- |
| `invalid_options` | Options missing or malformed (both or neither of `sourceTraceId` and `cassette`, a bad ID) |
| `no_server` | No server to download from: the SDK has no API key, the server cannot be reached, or it answered with an unexpected status |
| `unauthorized` | The server refused the API key |
| `cassette_not_found` | The key's project has no such trace |
| `invalid_cassette` | The cassette is not a valid recording |
| `span_not_found` | The recording has no span `fromSpanId` |
| `not_replayable` | The trace or a call to serve cannot be replayed (see [What can be replayed](#what-can-be-replayed)) |
| `nested_replay` | `at.replay` was called inside another replay |

Outside a replay the SDK behaves exactly as before: none of these is ever
thrown into your code.

### Server endpoints

- `GET /v1/traces/:traceId/cassette`: the recording.
- `GET /v1/traces?replayOf=<traceId>`: the replays of a trace, newest first.
- `GET /v1/diff?base=<traceId>&head=<traceId>`: two traces aligned span by
  span.

Every field is in [INGESTION_API.md](INGESTION_API.md).
