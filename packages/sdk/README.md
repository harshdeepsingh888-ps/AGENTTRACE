# @agenttrace/sdk

The TypeScript SDK for [AgentTrace](https://github.com/harshdeepsingh888-ps/AGENTTRACE/blob/master/README.md). It records your agent's
steps, LLM calls and tool calls as spans, and sends them to an AgentTrace
server in the background.

- **Zero runtime dependencies.** The OpenAI and Anthropic wrappers work by
  shape, so you do not need either SDK unless you use it.
- **It never gets in your way.** The SDK never throws into your code, and
  never changes what your functions return or throw. If the server is down,
  your agent still runs.
- Node.js 20 or later. ESM and CommonJS builds, with type declarations.

## Install

```bash
npm install @agenttrace/sdk
```

> **Warning:** This package is not on npm yet. The `@agenttrace/sdk` there now belongs to an **unrelated** project
> with the same name. Until this one is published, use it from a clone of the repository.

Inside the AgentTrace repository it is a workspace package, and `npm
install` at the root links it. To use a build of your checkout from
another project, build it and install the folder:

```bash
npm run build -w @agenttrace/sdk
cd ../your-project
npm install /path/to/AGENTTRACE/packages/sdk
```

## Quickstart

Start the server and create an API key (see the
[root README](https://github.com/harshdeepsingh888-ps/AGENTTRACE/blob/master/README.md#quickstart)), then set:

```bash
export AGENTTRACE_API_KEY="at_..."
export AGENTTRACE_BASE_URL="http://localhost:4000"   # the default
```

```ts
import OpenAI from "openai";
import { createAgentTrace, wrapOpenAI } from "@agenttrace/sdk";

const at = createAgentTrace(); // reads AGENTTRACE_API_KEY and AGENTTRACE_BASE_URL
const openai = wrapOpenAI(new OpenAI());
const question = "How do I reset my password?";

const searchDocs = at.wrap(
  async (query: string) => [`Result for ${query}`],
  { name: "search_docs", kind: "retrieval" },
);

const answer = await at.trace("support-agent", { input: { question } }, async () => {
  const docs = await searchDocs(question);
  const completion = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    messages: [
      { role: "system", content: `Answer from these documents:\n${docs.join("\n")}` },
      { role: "user", content: question },
    ],
  });
  return completion.choices[0]?.message.content;
});

// In a script: send what is still queued before the process exits.
await at.shutdown();
```

This records one trace: a `support-agent` span with two children,
`search_docs` and `chat gpt-4o-mini`.

For a complete agent that runs without an OpenAI key, see
[examples/basic-agent](https://github.com/harshdeepsingh888-ps/AGENTTRACE/blob/master/examples/basic-agent/src/agent.ts) (`npm run
example` from the root).

## API

### `createAgentTrace(options?)`

Returns an `AgentTrace`. It never throws. A bad option is reported and
replaced by its default. Without an API key the SDK is disabled: every call
below still runs your code, records nothing, and you get one `disabled`
message. Options are listed under [Configuration](#configuration).

### `at.trace(name, [options], fn)`

Runs `fn` as the root span of a **new trace**, even when called inside
another span. The kind defaults to `"agent"`. `fn` receives the span's
handle.

Returns a Promise of `fn`'s result. If `fn` throws or rejects, the span is
marked `error` and the promise rejects with the same error, unchanged.

### `at.span(name, [options], fn)`

Like `trace()`, but the span is a child of the active span. Outside any
span it starts a new trace. The kind defaults to `"function"`.

The active span follows your async calls through `AsyncLocalStorage`, so
nested `span()`, `wrap()` and LLM calls attach to the right parent without
any handle being passed around.

### `at.wrap(fn, options?)`

Returns a function with the same signature as `fn` that records every call
as a span:

- **Input:** the arguments, as an array.
- **Output:** the return value, or what the returned promise resolves to.

The wrapped function returns exactly what `fn` returns. A synchronous `fn`
stays synchronous, and an async one returns the same promise object.

| Option | Default |
| --- | --- |
| `name` | `fn.name` |
| `kind` | `"function"` |
| `attributes` | none |
| `replay` | `"cache"` or `"rerun"`: what [`at.replay`](#atreplayoptions-fn) does with it before the replay point. Default: serve `llm`, `tool` and `retrieval`, rerun the rest |

Wrap anything with side effects (sending email, paying, writing) with
`kind: "tool"`: a replay serves tools from the recording before the replay
point, and blocks a tool call with a new input after it unless allowed.

### Span options

`trace()` and `span()` accept an options object as their second argument.

| Option | Meaning |
| --- | --- |
| `kind` | `"agent"`, `"llm"`, `"tool"`, `"retrieval"` or `"function"` |
| `input` | What the step received. Any value |
| `attributes` | Extra key/value data, ideally with [OpenTelemetry GenAI](https://opentelemetry.io/docs/specs/semconv/gen-ai/) names |
| `replay` | As for `wrap()` |

### The span handle

`fn` in `trace()` and `span()` receives a `SpanHandle`. None of its methods
throw. Calls after the span ends are ignored, and reported once as
`span_already_ended`.

| Member | Purpose |
| --- | --- |
| `traceId`, `spanId` | The span's ids, as hex strings. All zeros when the SDK is disabled |
| `setAttributes(attributes)` | Merges more attributes into the span |
| `setModel(model, provider?)` | Records the model, and optionally the provider |
| `setUsage({ inputTokens?, outputTokens?, costUsd? })` | Records usage. Fields you leave out keep their earlier values |
| `setOutput(value)` | Records `value` as the output, in place of the return value |

### `wrapOpenAI(client, options?)` and `wrapAnthropic(client, options?)`

These trace four methods. Each call becomes an `llm` span, a child of the
active span.

| Wrapper | Method |
| --- | --- |
| `wrapOpenAI` | `client.chat.completions.create` (OpenAI and compatible clients) |
| `wrapOpenAI` | `client.responses.create` (OpenAI's Responses API), if the client has it |
| `wrapAnthropic` | `client.messages.create` |
| `wrapAnthropic` | `client.beta.messages.create`, if the client has it |

| Field | Value |
| --- | --- |
| name | `chat <model>`, with the model from the request |
| provider | `openai` or `anthropic` |
| model | From the response (`gpt-4o-mini-2024-07-18`), else from the request |
| input | The request parameters, minus any `AbortSignal`. The second argument (headers, timeouts) is never recorded |
| output | Chat Completions: the assistant message, `choices[].message` (an array when `n > 1`). Responses: the response's `output` items. Anthropic: `{ role, content }` |
| tokens | From `usage`: `prompt_tokens` and `completion_tokens`, or `input_tokens` and `output_tokens` for Responses and Anthropic. `inputTokens` is every prompt token, cached ones included: for Anthropic, it adds the cache reads and cache writes to `input_tokens` |
| attributes | `gen_ai.response.id` and `gen_ai.response.finish_reasons`. For Responses, the finish reason is `incomplete_details.reason` if there is one, else `status`. The cache counts and serving details below, when the response reports them |

The cached part of `inputTokens` is kept in two attributes, set only when the
response reports the count (0 included):

| Attribute | OpenAI | Anthropic |
| --- | --- | --- |
| `gen_ai.usage.cache_read.input_tokens` | `usage.prompt_tokens_details.cached_tokens` (Chat Completions, including a stream's final usage chunk) or `usage.input_tokens_details.cached_tokens` (Responses) | `usage.cache_read_input_tokens` |
| `gen_ai.usage.cache_creation.input_tokens` | `usage.prompt_tokens_details.cache_write_tokens` (Chat Completions, including a stream's final usage chunk) or `usage.input_tokens_details.cache_write_tokens` (Responses) | `usage.cache_creation_input_tokens` |

So that a cost can use the rate the call was actually billed at, the span
also keeps what the response says about how it was served, each only when
reported (0 included):

| Attribute | OpenAI | Anthropic |
| --- | --- | --- |
| `anthropic.usage.cache_creation.ephemeral_5m_input_tokens` | Not reported by OpenAI | `usage.cache_creation.ephemeral_5m_input_tokens` |
| `anthropic.usage.cache_creation.ephemeral_1h_input_tokens` | Not reported by OpenAI | `usage.cache_creation.ephemeral_1h_input_tokens` |
| `openai.usage.cache_creation.ttl_30m_input_tokens` | `usage.input_tokens_details.cache_write_tokens_details.ttl_30m_tokens` (Responses) | Not reported by Anthropic |
| `openai.usage.cache_creation.ttl_12h_input_tokens` | `usage.input_tokens_details.cache_write_tokens_details.ttl_12h_tokens` (Responses) | Not reported by Anthropic |
| `agenttrace.llm.service_tier` | `service_tier` of the response (for a stream, the last chunk that has it), verbatim: `"priority"` and `"fast"` are both OpenAI's Fast tier; `"auto"` is never recorded | `usage.service_tier` |
| `agenttrace.llm.speed` | Not reported by OpenAI | `usage.speed` |

For an Anthropic stream these are read from `message_start` and updated by
`message_delta`; a field a later event leaves out or sends as `null` keeps
its earlier value, as does each key inside `cache_creation`.

A call served in a replay hands back these counts and details where the
response had them, but its own span records no tokens and none of these
attributes: nothing was spent.

A Responses API response with `status: "failed"` reaches you as the API
returned it, and its span is marked `error` with the response's `error.code`
and `error.message`.

The SDK helpers built on these methods are traced through them, one span per
request:

- OpenAI: `chat.completions.parse()`, `chat.completions.stream()`,
  `responses.parse()` and `responses.stream()`. A `parse()` helper's span
  holds the response it returns, `parsed` fields included;
- Anthropic: `messages.stream()`, `beta.messages.stream()`, and
  `beta.messages.toolRunner()` without `stream: true` (one span per turn).

`beta.messages.toolRunner({ ..., stream: true })` is not traced: each turn
starts an `llm` span that is never sent. The runner calls
`beta.messages.create`, takes the raw response from the promise it returns,
and parses it itself, so that promise is never parsed. `thread: false`
takes the same path. To trace a streaming tool loop, run the runner without
`stream: true`, or call `beta.messages.stream()` in your own loop.

The SDK does not compute a cost: `costUsd` stays empty unless you set it.
The server estimates one from the model's list price, using the tokens and
the attributes above: see [docs/COSTS.md](https://github.com/harshdeepsingh888-ps/AGENTTRACE/blob/master/docs/COSTS.md).

The client is patched in place and returned. Wrapping the same client twice
has no further effect. The calls return exactly what they return
unwrapped: the `APIPromise` keeps `.withResponse()` and `.asResponse()`,
and a stream is still the provider's own `Stream` object, with its
`controller` and methods.

**When a span ends.** The SDK never reads the response body itself: it
records the response when the client parses it, which happens when you
read the result, with `await` or `.withResponse()`. HTTP and network errors
end the span as soon as they happen. Two consequences:

- if you take the raw response with `.asResponse()`, the body is yours to
  read, and the span ends then, without output or tokens;
- a call whose result you never read is not parsed, so its span is never
  sent.

The spans go to `options.agentTrace` if you pass one. Otherwise they go to
the most recently created `AgentTrace`, looked up at each call. That is why
`wrapOpenAI` can run before `createAgentTrace`.

**Streaming.** With `stream: true`, chunks reach you unchanged while the
SDK rebuilds the message: text, tool calls and tool arguments. Every way of
reading the stream is traced, once: `for await`, `toReadableStream()`, and
both branches of `tee()`, whose chunks are counted once, not per branch. The
span ends when one of these happens:

- the stream is read to the end;
- the stream fails, and the span is marked `error`;
- you stop early (`break` out of `for await`). The span is then marked
  `agenttrace.stream.incomplete = true`.

OpenAI's Chat Completions API sends token usage in a stream only if you
ask for it with `stream_options: { include_usage: true }`. The SDK never
adds that for you, because it changes the chunks you receive. Responses and
Anthropic streams always carry usage.

A Responses API stream is recorded from its final event,
`response.completed`, `response.incomplete` or `response.failed`, which
holds the whole response: output, model and usage. If you stop reading
before that event, the span's output is the `response.output_text.delta`
text received so far, without tokens, and the span is marked
`agenttrace.stream.incomplete = true`.

Other methods, such as `embeddings.create`, are not traced.

### `at.flush()`

Sends every span queued so far. The promise resolves when that is done, and
never rejects.

### `at.shutdown()`

Flushes, then stops recording. Spans started afterwards are not recorded,
but your functions still run.

### `at.stats()`

Returns counters:

- `queuedSpans`: spans waiting to be sent;
- `exportedSpans`: spans the server accepted;
- `droppedSpans`: spans given up on.

### `at.replay(options, fn)`

Runs `fn` again as a replay of a recorded trace, from one of its spans:
`llm`, `tool` and `retrieval` calls before that span return their recorded
results without running (no network, no tokens), and that span and
everything after it run live. The replay is recorded as a new trace linked
to the source, which the viewer can compare with it.

```ts
const result = await at.replay(
  { sourceTraceId: "<trace id>", fromSpanId: "<span id>", liveTools: ["search"] },
  () => runMyAgent(question),
);
await at.flush();
console.log(result.traceId, result.outcome, result.divergences);
```

It rejects only with `ReplaySetupError`, before `fn` runs. In a replay, and
only there, a call can throw `ReplayDivergenceError` (it differs from the
recording before the replay point) or `ReplayBlockedError` (a tool not in
`liveTools` would run with a new input after it). Options, results, what
can be replayed and the limitations are in
[docs/REPLAY.md](https://github.com/harshdeepsingh888-ps/AGENTTRACE/blob/master/docs/REPLAY.md).

Without `fromSpanId`, the whole run is replayed: every recorded `llm`,
`tool` and `retrieval` call is served, and your own code runs again.

### `at.record(fn)`

Runs `fn` live. It resolves to `{ cassette, traceId, outcome }` once every
span of the first trace `fn` started has ended. The cassette is the one the
server would return for that trace (`GET /v1/traces/:traceId/cassette`),
built in memory, so no API key or server is needed.

## Vercel AI SDK

```ts
import { agentTraceMiddleware, traceTools } from "@agenttrace/sdk";
import { generateText, wrapLanguageModel } from "ai";

const result = await generateText({
  model: wrapLanguageModel({ model, middleware: agentTraceMiddleware() }),
  tools: traceTools({ search, saveNote }),
  prompt,
});
```

The middleware records each model call, streamed or not, as an `llm`
span. `traceTools` records each tool's `execute` as a `tool` span. Both
replay. See [docs/AI_SDK.md](https://github.com/harshdeepsingh888-ps/AGENTTRACE/blob/master/docs/AI_SDK.md).

## Traces as tests

`@agenttrace/sdk/testing` turns a recorded run into a regression test that
replays offline:

```ts
import { cassetteTest } from "@agenttrace/sdk/testing";

const { value } = await cassetteTest({
  agentTrace: at,
  cassette: "test/cassettes/agent.cassette.json",
  run: () => runMyAgent(question),
});
```

Record the cassette once with `AGENTTRACE_RECORD=missing`. After that, the
test fails with `CassetteTestError` when a call, the outcome or the output
changes. It works under `node:test`, vitest and jest. See
[docs/TESTING.md](https://github.com/harshdeepsingh888-ps/AGENTTRACE/blob/master/docs/TESTING.md).

## Configuration

| Option | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `apiKey` | `AGENTTRACE_API_KEY` | none | Your project's key. Without one the SDK is disabled |
| `baseUrl` | `AGENTTRACE_BASE_URL` | `http://localhost:4000` | The server. Spans go to `<baseUrl>/v1/spans`. Must be http or https |
| `enabled` | | `true` | `false` makes the SDK a no-op. Your code still runs |
| `captureContent` | | `true` | `false` records no inputs or outputs. See [captureContent](#capturecontent) |
| `maxPayloadBytes` | | `1048576` (1 MiB) | Largest input, output or attributes of one span, as UTF-8 JSON. At least 1024 |
| `maxQueueSize` | | `10000` | Spans waiting to be sent. Beyond this, the oldest queued span is dropped for each new one, and counted |
| `maxBatchSize` | | `200` | Spans per request, from 1 to 1000 (the server's limit) |
| `maxBatchBytes` | | `4194304` (4 MiB) | Uncompressed request body. Larger batches are split. At least 1024 |
| `flushIntervalMs` | | `1000` | How long a span may wait before it is sent |
| `logger` | | `console.warn`, once per problem type | Receives every problem as `{ type, message, error? }` |
| `fetch` | | the global `fetch` | The transport. For tests and custom transports |
| `clock` | | system timers | For tests |

An option given in code wins over its environment variable. A number that
is not an integer, or is out of range, is reported as `invalid_option` and
replaced by its default or clamped.

The server accepts request bodies up to 5 MiB by default
(`INGEST_MAX_BODY_BYTES`). Keep `maxBatchBytes` under that.

### captureContent

Inputs and outputs are often prompts, documents and personal data. With
`captureContent: false` the SDK sends neither, for any span, LLM spans
included.

It still sends:

- names, kinds and timing;
- status, with the error's type and message;
- model, provider and token usage;
- attributes.

Keep content out of the attributes you set yourself.

## Shutdown

Spans are sent in the background, in batches. In a short-lived script,
`await at.shutdown()` before the process exits. Otherwise the last spans can
be lost.

The SDK also flushes on Node's `beforeExit` event, which covers a script
that simply runs out of work. `beforeExit` does not fire on
`process.exit()`, on a signal, or after an uncaught exception.

In a long-running server, call `at.shutdown()` from your SIGTERM handler.

Neither the flush timer nor a retry's wait keeps a process alive on its own.
When the process runs out of work, the `beforeExit` flush tries each batch
once: if the server cannot be reached, the spans still queued are dropped,
counted in `stats().droppedSpans`, with one warning, and the process exits.
`await at.shutdown()` keeps retrying (each wait at most 30 seconds) instead.

## How spans are sent

- **Batching.** Spans are queued and sent every `flushIntervalMs`, or
  sooner when a batch fills. Bodies over 16 KiB are gzipped.
- **Retries.** These are retried up to 3 attempts, with exponential backoff
  and jitter (1 s base, 30 s cap), honoring `Retry-After`:
  - `408`, `429` and `5xx` responses;
  - network errors and timeouts (10 s per request).
- **Other errors:**
  - `401` stops sending and drops the queue: the key is wrong.
  - `413` splits the batch in two. A single span that is still too large is
    dropped.
  - Any other `4xx` drops the batch and reports the server's message.
- **Retries are safe.** The server ignores spans it already has.

## Values and limits

Any value can be an input, output or attribute. The SDK converts it to JSON
without throwing:

| Value | Becomes |
| --- | --- |
| Circular reference | `"[Circular]"` |
| BigInt | A string |
| `Map` | An object |
| `Set` | An array |
| `Date` | An ISO string |
| `Error` | `{ name, message }` |
| Binary data | `"[Binary N bytes sha256:<hex>]"`: its length and the SHA-256 of its bytes |
| Function, symbol, `undefined` | Omitted |
| A property whose getter throws | Omitted |
| An object whose `toJSON` throws | `"[Unserializable]"` |

PostgreSQL cannot store NUL characters or unpaired UTF-16 surrogates, so
they become `U+FFFD`.

A value over `maxPayloadBytes` is replaced by
`{ "agenttrace.truncated": true, limitBytes, preview }`. The span then lists
the field in its `agenttrace.truncated_fields` attribute.

Text fields are cut to the server's limits:

- names: 1024 characters;
- model, provider and error type: 256 characters;
- error message: 32,768 characters.

Inputs are serialized when the span ends. If you change an input object
while its span runs, the span records the changed object.

## Problems

Problems go to `logger`, never to your code. Each has one of these types:

| Type | Meaning |
| --- | --- |
| `disabled` | No API key, `enabled: false`, a bad `baseUrl`, or no `fetch` |
| `invalid_option` | An option was out of range and was replaced |
| `span_already_ended` | A span handle was used after its span ended |
| `queue_full` | The oldest queued spans are being dropped because `maxQueueSize` was reached. Reported once each time the queue fills, not once per span: it is reported again only after a flush leaves the queue below `maxQueueSize` |
| `unauthorized` | The server rejected the API key (`401`) |
| `span_too_large` | A span was too large for the server, even alone |
| `export_rejected` | The server rejected a batch (`4xx`) |
| `export_failed` | A batch could not be sent after all retries |
| `internal` | A bug in the SDK. Your code was not affected |

## Development

From the repository root:

```bash
npm run typecheck -w @agenttrace/sdk
npm test -w @agenttrace/sdk
npm run build -w @agenttrace/sdk
```

Tests run against the source. The build writes `dist/` with tsup, then
checks that the ESM and CommonJS builds load and export the same names.

`test/compat.test.ts` runs the wrappers against the real `openai` and
`@anthropic-ai/sdk` clients, with a fake `fetch` passed to each client that
answers with JSON or server-sent events: no network, no API keys. Both
packages are dev dependencies only. The SDK has no runtime dependencies.
