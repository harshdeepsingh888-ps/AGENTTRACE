# Tracing the Vercel AI SDK

`@agenttrace/sdk` records an [AI SDK](https://ai-sdk.dev) agent with two
calls:

- `agentTraceMiddleware()` records every model call as an `llm` span;
- `traceTools()` records every tool execution as a `tool` span.

Recorded runs can then be [replayed](REPLAY.md) from any step.

## Quickstart

```ts
import { openai } from "@ai-sdk/openai";
import { agentTraceMiddleware, createAgentTrace, traceTools } from "@agenttrace/sdk";
import { generateText, jsonSchema, stepCountIs, tool, wrapLanguageModel } from "ai";

const at = createAgentTrace(); // reads AGENTTRACE_API_KEY

const model = wrapLanguageModel({ model: openai("gpt-4.1-mini"), middleware: agentTraceMiddleware() });
const tools = traceTools({
  weather: tool({
    description: "The current weather in a city",
    inputSchema: jsonSchema<{ city: string }>({ type: "object", properties: { city: { type: "string" } }, required: ["city"] }),
    execute: async ({ city }) => `${city}: 12C, light rain`,
  }),
});

const answer = await at.trace("weather-agent", async () => {
  const result = await generateText({ model, tools, prompt: "Do I need an umbrella in Oslo?", stopWhen: stepCountIs(3) });
  return result.text;
});
await at.shutdown();
```

`streamText` works the same way. Both functions take
`{ agentTrace }` to record into a given AgentTrace. Without it, they use
the most recently created one.

## What is recorded

**Each model call (`doGenerate` or `doStream`) is one `llm` span.**
- **Name:** `chat <modelId>`.
- **Provider:** `model.provider` up to its first dot, so `openai.chat` is recorded as `openai`.
- **Input:**
  - the prompt;
  - the tools, as their name, description and input schema;
  - `toolChoice`, the sampling settings, `responseFormat`, `seed`, `reasoning` and `providerOptions`.
- **Never recorded:** headers and the abort signal.
- **Bytes in a prompt**, such as an image's data, are recorded as `{ "agenttrace.bytes": <length>, "sha256": "<hex>" }`. The same file always gives the same input.
- **Output:** the call's content parts (text, reasoning, tool calls, tool results, sources).
  - Each tool call's `input` is kept as the exact text the model sent.
- **Model:** the response's model id.
- **Token usage:** the input and output totals. The input total (`inputTokens.total`) counts every prompt token, cached ones included.
- **SDK attributes:**

  | Attribute | Value |
  | --- | --- |
  | `gen_ai.usage.cache_read.input_tokens` | `inputTokens.cacheRead`, the prompt tokens read from the provider's cache, when the provider reports it |
  | `gen_ai.usage.cache_creation.input_tokens` | `inputTokens.cacheWrite`, the prompt tokens written to the provider's cache, when the provider reports it |
  | `agenttrace.ai_sdk.finish_reason` | `{ unified, raw }` |
  | `agenttrace.ai_sdk.usage` | the full usage, nested as the AI SDK reports it |
  | `agenttrace.ai_sdk.response` | `{ id, modelId, timestamp }`, with `timestamp` as an ISO string |
  | `agenttrace.ai_sdk.provider_metadata` | the provider metadata |

  The OpenAI and Anthropic wrappers also record the cache write split by TTL, the service tier and Anthropic's speed mode (`anthropic.usage.cache_creation.*`, `openai.usage.cache_creation.*`, `agenttrace.llm.service_tier`, `agenttrace.llm.speed`). This integration records none of them: the provider package it was checked against (`@ai-sdk/openai-compatible` 3.0.105 with `@ai-sdk/provider` 4.0.40) does not report them in the usage or provider metadata. It does map OpenAI's `cache_write_tokens` to `inputTokens.cacheWrite`, so the cache write total is recorded. `@ai-sdk/openai` and `@ai-sdk/anthropic` were not checked: they are not installed here. Whatever a provider puts in `usage.raw` is kept, untouched, in `agenttrace.ai_sdk.usage`.

**A stream passes through unchanged.** It is read only as fast as the caller reads it. Its span ends with the stream:
- if the stream fails, or the caller cancels it, the span is marked `agenttrace.stream.incomplete`;
- if the stream carries an `error` part, the span's status is `error`.

**Each tool execution is one `tool` span.**
- It is named after the tool's key in the tool set.
- Its input is the tool's input, the first argument of `execute`.
- A tool without `execute` is left as it is.
- A tool runs where the model call that asked for it was made, even when the stream is read outside the trace that started it.

## Replay

In a replay, a model call before the replay point is served from the recording and never reaches the model.
- **A served `generateText` step** gets the recorded:
  - content;
  - finish reason;
  - usage;
  - provider metadata;
  - response id, model id and timestamp.
- **A served `streamText` step** gets these parts, rebuilt from the recording:
  1. `stream-start`;
  2. `response-metadata`;
  3. each text and reasoning part as start, delta and end;
  4. each tool call's input as `tool-input-*` parts, followed by the call itself;
  5. `finish`.
- **A served span records no usage:** nothing was spent.
- **A recorded error** is thrown again.

Tools follow the usual [replay rules](REPLAY.md):
- **Before the replay point:** a tool is served from the recording. Parallel calls of one tool are matched by their input, whatever order they start in.
- **After the replay point:** a tool runs live only if it is in `liveTools`, or if its input matches a recorded call, which is then served. Otherwise it is blocked with a `ReplayBlockedError`. The AI SDK returns that error to the model as the tool's result.

## Versions and limits

- **Supported version:** `ai` 7 (language model specification v4).
- **`ai` 6 (specification v3) is not supported.** Its types differ from v4 by more than the version string. v3 has no `interrupted` finish reason, no `reasoning` call option, no `ping`, custom-content or reasoning-file stream parts, and no citations on text.
- **This package's types import nothing from the AI SDK.**
  - `agentTraceMiddleware()` is typed by its own shape, which is assignable to `LanguageModelV4Middleware`.
  - `traceTools()` returns the tool set with the type it was given.
- **Provider metadata, usage and response details are SDK attributes.** Strings in them are cut to 256 characters, so a long one replays cut.
- **Bytes are recorded only as their hash.** A served call that returned a file returns the hash in place of the bytes.
- **Streamed tool results are not supported.** If `execute` is an async generator, it is recorded without its output and cannot be served.
