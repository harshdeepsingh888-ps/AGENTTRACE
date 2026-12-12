import assert from "node:assert/strict";
import test, { describe } from "node:test";

import Anthropic from "@anthropic-ai/sdk";
import { betaTool } from "@anthropic-ai/sdk/helpers/beta/json-schema";
import OpenAI from "openai";
import { Stream as OpenAIStream } from "openai/streaming";

import { wrapAnthropic, wrapOpenAI } from "../src/index";
import { STREAM_INCOMPLETE_ATTRIBUTE } from "../src/llm/common";
import type { ExportedSpan } from "../src/types";
import { createTestTrace } from "./helpers/test-trace";

/**
 * The wrappers against the real openai and @anthropic-ai/sdk clients. Each
 * client gets a fake fetch in its constructor that answers with JSON or
 * SSE, so there is no network and no API key. Every case checks both
 * sides: the caller gets the client's normal result, and exactly one
 * correct llm span is sent.
 */

// --- A fake HTTP API ---------------------------------------------------------

interface SentRequest {
  url: string;
  headers: Headers;
  body: Record<string, unknown> | undefined;
}

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Answers each request with the next reply, in order, and records what was sent. */
function fakeApi(...replies: Array<() => Response>): { fetch: Fetch; requests: SentRequest[] } {
  const requests: SentRequest[] = [];
  const fetch: Fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const text = typeof init?.body === "string" ? init.body : undefined;
    requests.push({
      url,
      headers: new Headers(init?.headers),
      body: text === undefined ? undefined : (JSON.parse(text) as Record<string, unknown>),
    });
    const reply = replies.shift();
    if (reply === undefined) {
      throw new Error(`No reply left for ${url}`);
    }
    return reply();
  };
  return { fetch, requests };
}

function json(body: unknown, status = 200): () => Response {
  return () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", "x-request-id": "req_compat" },
    });
}

interface SseEvent {
  event?: string;
  data: unknown;
}

/** An SSE body; OpenAI's Chat Completions API ends its streams with [DONE]. */
function sse(events: SseEvent[], { done = false } = {}): () => Response {
  const text =
    events
      .map(({ event, data }) => `${event === undefined ? "" : `event: ${event}\n`}data: ${JSON.stringify(data)}\n\n`)
      .join("") + (done ? "data: [DONE]\n\n" : "");
  return () =>
    new Response(text, {
      status: 200,
      headers: { "content-type": "text/event-stream", "x-request-id": "req_compat" },
    });
}

function openAI(fetch: Fetch): OpenAI {
  return new OpenAI({ apiKey: "sk-compat-test", baseURL: "http://openai.test/v1", fetch, maxRetries: 0 });
}

function anthropic(fetch: Fetch): Anthropic {
  return new Anthropic({ apiKey: "sk-ant-compat-test", baseURL: "http://anthropic.test", fetch, maxRetries: 0 });
}

/** The llm spans sent so far. */
async function llmSpans(sent: () => Promise<ExportedSpan[]>): Promise<ExportedSpan[]> {
  return (await sent()).filter((span) => span.kind === "llm");
}

/** The one llm span sent; fails if there is not exactly one. */
async function onlyLlmSpan(sent: () => Promise<ExportedSpan[]>): Promise<ExportedSpan> {
  const spans = await llmSpans(sent);
  assert.equal(spans.length, 1, `expected one llm span, got ${spans.length}`);
  return spans[0] as ExportedSpan;
}

interface ExpectedLlmSpan {
  status?: "ok" | "error";
  provider: "openai" | "anthropic";
  model: string;
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  output: unknown;
  /** The stream was abandoned: agenttrace.stream.incomplete is set. */
  incomplete?: boolean;
}

/** Checks all of a span's status, provider, model, tokens and output. */
function assertLlmSpan(span: ExportedSpan, expected: ExpectedLlmSpan): void {
  assert.equal(span.kind, "llm");
  assert.equal(span.status, expected.status ?? "ok");
  assert.equal(span.provider, expected.provider);
  assert.equal(span.model, expected.model);
  assert.equal(span.inputTokens, expected.inputTokens);
  assert.equal(span.outputTokens, expected.outputTokens);
  assert.deepEqual(span.output, expected.output);
  assert.equal(span.attributes?.[STREAM_INCOMPLETE_ATTRIBUTE], expected.incomplete === true ? true : undefined);
}

/** What the caller got, as it would be serialized: `undefined` fields dropped. */
function asJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

async function readAll<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iterable) {
    items.push(item);
  }
  return items;
}

// --- OpenAI fixtures ---------------------------------------------------------

const GPT = "gpt-4o-mini";
const GPT_VERSION = "gpt-4o-mini-2024-07-18";

const COMPLETION = {
  id: "chatcmpl-compat",
  object: "chat.completion",
  created: 1_767_225_600,
  model: GPT_VERSION,
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "Hello from the API!", refusal: null },
      logprobs: null,
      finish_reason: "stop",
    },
  ],
  usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 },
};

function chunk(delta: Record<string, unknown>, finishReason: string | null = null) {
  return {
    id: "chatcmpl-stream",
    object: "chat.completion.chunk",
    created: 1_767_225_600,
    model: GPT_VERSION,
    choices: [{ index: 0, delta, logprobs: null, finish_reason: finishReason }],
  };
}

/** A streamed completion, ending with the usage chunk include_usage asks for. */
const CHUNKS = [
  chunk({ role: "assistant", content: "" }),
  chunk({ content: "Hello" }),
  chunk({ content: " there" }),
  chunk({}, "stop"),
  {
    id: "chatcmpl-stream",
    object: "chat.completion.chunk",
    created: 1_767_225_600,
    model: GPT_VERSION,
    choices: [],
    usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
  },
];

const chatStream = () => sse(CHUNKS.map((data) => ({ data })), { done: true });

const STREAM_REQUEST = {
  model: GPT,
  messages: [{ role: "user" as const, content: "Hi" }],
  stream: true as const,
  stream_options: { include_usage: true },
};

const COMPLETION_SPAN: ExpectedLlmSpan = {
  provider: "openai",
  model: GPT_VERSION,
  inputTokens: 11,
  outputTokens: 5,
  output: { role: "assistant", content: "Hello from the API!", refusal: null },
};

function assertStreamedChatSpan(span: ExportedSpan): void {
  assert.equal(span.name, `chat ${GPT}`);
  assertLlmSpan(span, {
    provider: "openai",
    model: GPT_VERSION,
    inputTokens: 9,
    outputTokens: 2,
    output: { role: "assistant", content: "Hello there" },
  });
}

const RESPONSES_MODEL = "gpt-4.1-mini";
const RESPONSE = {
  id: "resp_compat",
  object: "response",
  created_at: 1_767_225_600,
  status: "completed",
  model: "gpt-4.1-mini-2025-04-14",
  output: [
    {
      type: "message",
      id: "msg_compat",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: "Hi from Responses", annotations: [] }],
    },
  ],
  usage: {
    input_tokens: 20,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 6,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 26,
  },
  error: null,
  incomplete_details: null,
};

function responseEvent(type: string, fields: Record<string, unknown>, sequence: number): SseEvent {
  return { event: type, data: { type, sequence_number: sequence, ...fields } };
}

const OUTPUT_MESSAGE = RESPONSE.output[0] as (typeof RESPONSE.output)[number];
const TEXT_PART = { item_id: "msg_compat", output_index: 0, content_index: 0 };

/** The events of a streamed response, in the order the API sends them. */
const RESPONSE_EVENTS: SseEvent[] = [
  ["response.created", { response: { ...RESPONSE, status: "in_progress", output: [], usage: null } }],
  ["response.in_progress", { response: { ...RESPONSE, status: "in_progress", output: [], usage: null } }],
  ["response.output_item.added", { output_index: 0, item: { ...OUTPUT_MESSAGE, status: "in_progress", content: [] } }],
  ["response.content_part.added", { ...TEXT_PART, part: { type: "output_text", text: "", annotations: [] } }],
  ["response.output_text.delta", { ...TEXT_PART, delta: "Hi from " }],
  ["response.output_text.delta", { ...TEXT_PART, delta: "Responses" }],
  ["response.output_text.done", { ...TEXT_PART, text: "Hi from Responses" }],
  ["response.content_part.done", { ...TEXT_PART, part: OUTPUT_MESSAGE.content[0] }],
  ["response.output_item.done", { output_index: 0, item: OUTPUT_MESSAGE }],
  ["response.completed", { response: RESPONSE }],
].map(([type, fields], sequence) => responseEvent(type as string, fields as Record<string, unknown>, sequence));
const FIRST_DELTA = RESPONSE_EVENTS.findIndex((event) => event.event === "response.output_text.delta");

const RESPONSE_SPAN: ExpectedLlmSpan = {
  provider: "openai",
  model: RESPONSE.model,
  inputTokens: 20,
  outputTokens: 6,
  output: RESPONSE.output,
};

// --- Anthropic fixtures ------------------------------------------------------

const CLAUDE = "claude-sonnet-4-5";
const CLAUDE_VERSION = "claude-sonnet-4-5-20250929";

function message(content: unknown[], stopReason = "end_turn", id = "msg_compat") {
  return {
    id,
    type: "message",
    role: "assistant",
    model: CLAUDE_VERSION,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 14, output_tokens: 6, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  };
}

const MESSAGE = message([{ type: "text", text: "Hello from Claude!" }]);

const MESSAGE_EVENTS: SseEvent[] = [
  {
    event: "message_start",
    data: {
      type: "message_start",
      message: { ...message([], "end_turn", "msg_stream"), stop_reason: null, usage: { input_tokens: 25, output_tokens: 1 } },
    },
  },
  { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
  { event: "ping", data: { type: "ping" } },
  { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } } },
  { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " there" } } },
  { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
  {
    event: "message_delta",
    data: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 7 } },
  },
  { event: "message_stop", data: { type: "message_stop" } },
];

const CLAUDE_REQUEST = { model: CLAUDE, max_tokens: 256, messages: [{ role: "user" as const, content: "Hi" }] };

const MESSAGE_SPAN: ExpectedLlmSpan = {
  provider: "anthropic",
  model: CLAUDE_VERSION,
  inputTokens: 14,
  outputTokens: 6,
  output: { role: "assistant", content: MESSAGE.content },
};

function assertStreamedClaudeSpan(span: ExportedSpan): void {
  assert.equal(span.name, `chat ${CLAUDE}`);
  assertLlmSpan(span, {
    provider: "anthropic",
    model: CLAUDE_VERSION,
    inputTokens: 25,
    outputTokens: 7,
    output: { role: "assistant", content: [{ type: "text", text: "Hello there" }] },
  });
}

// --- OpenAI Chat Completions -------------------------------------------------

describe("openai chat.completions.create", () => {
  test("non-streaming", async () => {
    const { at, sent } = createTestTrace();
    const api = fakeApi(json(COMPLETION));
    const client = wrapOpenAI(openAI(api.fetch), { agentTrace: at });

    const completion = await client.chat.completions.create({ model: GPT, messages: [{ role: "user", content: "Hi" }] });

    assert.equal(completion.choices[0]?.message.content, "Hello from the API!");
    const span = await onlyLlmSpan(sent);
    assert.equal(span.name, `chat ${GPT}`);
    assertLlmSpan(span, COMPLETION_SPAN);
    assert.deepEqual(span.input, { model: GPT, messages: [{ role: "user", content: "Hi" }] });
  });

  test(".withResponse()", async () => {
    const { at, sent } = createTestTrace();
    const client = wrapOpenAI(openAI(fakeApi(json(COMPLETION)).fetch), { agentTrace: at });

    const { data, response, request_id } = await client.chat.completions
      .create({ model: GPT, messages: [{ role: "user", content: "Hi" }] })
      .withResponse();

    assert.equal(data.choices[0]?.message.content, "Hello from the API!");
    assert.equal(response.status, 200);
    assert.equal(request_id, "req_compat");
    assertLlmSpan(await onlyLlmSpan(sent), COMPLETION_SPAN);
  });

  test("a stream read with for await", async () => {
    const { at, sent } = createTestTrace();
    const api = fakeApi(chatStream());
    const client = wrapOpenAI(openAI(api.fetch), { agentTrace: at });

    const stream = await client.chat.completions.create(STREAM_REQUEST);
    const chunks = await readAll(stream);

    // Still the client's own Stream, controller and all.
    assert.ok(stream instanceof OpenAIStream);
    assert.ok(stream.controller instanceof AbortController);
    assert.deepEqual(chunks, CHUNKS);
    assertStreamedChatSpan(await onlyLlmSpan(sent));
    // The request went out as the caller wrote it.
    assert.deepEqual(api.requests[0]?.body, STREAM_REQUEST);
  });

  test("a stream read through toReadableStream()", async () => {
    const { at, sent } = createTestTrace();
    const client = wrapOpenAI(openAI(fakeApi(chatStream()).fetch), { agentTrace: at });

    const stream = await client.chat.completions.create(STREAM_REQUEST);
    const decoder = new TextDecoder();
    let text = "";
    for await (const bytes of stream.toReadableStream()) {
      text += decoder.decode(bytes as Uint8Array, { stream: true });
    }

    const chunks = text.trim().split("\n").map((line) => JSON.parse(line) as unknown);
    assert.deepEqual(chunks, CHUNKS);
    assertStreamedChatSpan(await onlyLlmSpan(sent));
  });

  test("a stream split with tee(), both branches read", async () => {
    const { at, sent } = createTestTrace();
    const client = wrapOpenAI(openAI(fakeApi(chatStream()).fetch), { agentTrace: at });

    const stream = await client.chat.completions.create(STREAM_REQUEST);
    const [left, right] = stream.tee();
    const [leftChunks, rightChunks] = await Promise.all([readAll(left), readAll(right)]);

    assert.deepEqual(leftChunks, CHUNKS);
    assert.deepEqual(rightChunks, CHUNKS);
    assertStreamedChatSpan(await onlyLlmSpan(sent));
  });

  test("a stream abandoned with break is marked incomplete", async () => {
    const { at, sent } = createTestTrace();
    const client = wrapOpenAI(openAI(fakeApi(chatStream()).fetch), { agentTrace: at });

    const stream = await client.chat.completions.create(STREAM_REQUEST);
    const received: unknown[] = [];
    for await (const item of stream) {
      received.push(item);
      if (received.length === 2) {
        break;
      }
    }

    assert.equal(received.length, 2);
    assert.equal(stream.controller.signal.aborted, true);
    // The text so far; the usage chunk never came.
    assertLlmSpan(await onlyLlmSpan(sent), {
      provider: "openai",
      model: GPT_VERSION,
      inputTokens: undefined,
      outputTokens: undefined,
      output: { role: "assistant", content: "Hello" },
      incomplete: true,
    });
  });

  test("the chat.completions.stream() helper", async () => {
    const { at, sent } = createTestTrace();
    const client = wrapOpenAI(openAI(fakeApi(chatStream()).fetch), { agentTrace: at });

    const runner = client.chat.completions.stream({
      model: GPT,
      messages: [{ role: "user", content: "Hi" }],
      stream_options: { include_usage: true },
    });
    const deltas: string[] = [];
    runner.on("content", (delta) => deltas.push(delta));
    const final = await runner.finalChatCompletion();

    assert.equal(final.choices[0]?.message.content, "Hello there");
    assert.deepEqual(deltas, ["Hello", " there"]);
    assertStreamedChatSpan(await onlyLlmSpan(sent));
  });

  test("the chat.completions.parse() helper", async () => {
    const { at, sent } = createTestTrace();
    const structured = {
      ...COMPLETION,
      choices: [{ ...COMPLETION.choices[0], message: { role: "assistant", content: '{"city":"Oslo"}', refusal: null } }],
    };
    const client = wrapOpenAI(openAI(fakeApi(json(structured)).fetch), { agentTrace: at });

    const completion = await client.chat.completions.parse({
      model: GPT,
      messages: [{ role: "user", content: "Where?" }],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "place",
          strict: true,
          schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false },
        },
      },
    });

    assert.deepEqual(completion.choices[0]?.message.parsed, { city: "Oslo" });
    // The message the caller got, `parsed` included.
    assertLlmSpan(await onlyLlmSpan(sent), {
      ...COMPLETION_SPAN,
      output: asJson(completion.choices[0]?.message),
    });
    assert.deepEqual((await onlyLlmSpan(sent)).output, {
      role: "assistant",
      content: '{"city":"Oslo"}',
      refusal: null,
      parsed: { city: "Oslo" },
    });
  });

  test(".asResponse(): the body is left for the caller; the span ends without output", async () => {
    const { at, sent } = createTestTrace();
    const client = wrapOpenAI(openAI(fakeApi(json(COMPLETION)).fetch), { agentTrace: at });

    const response = await client.chat.completions
      .create({ model: GPT, messages: [{ role: "user", content: "Hi" }] })
      .asResponse();

    assert.deepEqual(await response.json(), COMPLETION);
    // The body was never parsed: the model is the request's.
    assertLlmSpan(await onlyLlmSpan(sent), {
      provider: "openai",
      model: GPT,
      inputTokens: undefined,
      outputTokens: undefined,
      output: undefined,
    });
  });

  test("an HTTP 400: the caller gets the client's own APIError, the span is an error", async () => {
    const { at, sent } = createTestTrace();
    const body = {
      error: { message: "The model `nope` does not exist", type: "invalid_request_error", param: "model", code: "model_not_found" },
    };
    const client = wrapOpenAI(openAI(fakeApi(json(body, 400)).fetch), { agentTrace: at });

    let caught: unknown;
    await client.chat.completions.create({ model: "nope", messages: [] }).catch((error: unknown) => {
      caught = error;
    });

    assert.ok(caught instanceof OpenAI.BadRequestError);
    assert.ok(caught instanceof OpenAI.APIError);
    assert.equal(caught.status, 400);
    assert.equal(caught.code, "model_not_found");
    const span = await onlyLlmSpan(sent);
    assert.equal(span.name, "chat nope");
    assertLlmSpan(span, {
      status: "error",
      provider: "openai",
      model: "nope",
      inputTokens: undefined,
      outputTokens: undefined,
      output: undefined,
    });
    assert.equal(span.error?.type, "BadRequestError");
    assert.equal(span.error?.message, caught.message);
  });
});

// --- OpenAI Responses --------------------------------------------------------

describe("openai responses.create", () => {
  test("non-streaming", async () => {
    const { at, sent } = createTestTrace();
    const client = wrapOpenAI(openAI(fakeApi(json(RESPONSE)).fetch), { agentTrace: at });

    const response = await client.responses.create({ model: RESPONSES_MODEL, input: "Say hi" });

    assert.equal(response.output_text, "Hi from Responses");
    const span = await onlyLlmSpan(sent);
    assert.equal(span.name, `chat ${RESPONSES_MODEL}`);
    assertLlmSpan(span, RESPONSE_SPAN);
    assert.deepEqual(span.input, { model: RESPONSES_MODEL, input: "Say hi" });
    assert.deepEqual(span.attributes?.["gen_ai.response.finish_reasons"], ["completed"]);
  });

  test("streaming: output, model and usage come from response.completed", async () => {
    const { at, sent } = createTestTrace();
    const client = wrapOpenAI(openAI(fakeApi(sse(RESPONSE_EVENTS)).fetch), { agentTrace: at });

    const stream = await client.responses.create({ model: RESPONSES_MODEL, input: "Say hi", stream: true });
    const events = await readAll(stream);

    assert.deepEqual(
      events.map((event) => event.type),
      RESPONSE_EVENTS.map((event) => event.event),
    );
    assertLlmSpan(await onlyLlmSpan(sent), RESPONSE_SPAN);
  });

  test("streaming, abandoned before response.completed: the text so far, marked incomplete", async () => {
    const { at, sent } = createTestTrace();
    const client = wrapOpenAI(openAI(fakeApi(sse(RESPONSE_EVENTS)).fetch), { agentTrace: at });

    const stream = await client.responses.create({ model: RESPONSES_MODEL, input: "Say hi", stream: true });
    let seen = 0;
    for await (const event of stream) {
      seen += 1;
      if (event.type === "response.output_text.delta") {
        break;
      }
    }

    assert.equal(seen, FIRST_DELTA + 1);
    // The model from response.created, the text from the deltas so far.
    assertLlmSpan(await onlyLlmSpan(sent), {
      provider: "openai",
      model: RESPONSE.model,
      inputTokens: undefined,
      outputTokens: undefined,
      output: "Hi from ",
      incomplete: true,
    });
  });

  test("the responses.stream() helper", async () => {
    const { at, sent } = createTestTrace();
    const client = wrapOpenAI(openAI(fakeApi(sse(RESPONSE_EVENTS)).fetch), { agentTrace: at });

    const stream = client.responses.stream({ model: RESPONSES_MODEL, input: "Say hi" });
    const deltas: string[] = [];
    stream.on("response.output_text.delta", (event) => deltas.push(event.delta));
    const final = await stream.finalResponse();

    assert.equal(final.output_text, "Hi from Responses");
    assert.deepEqual(deltas, ["Hi from ", "Responses"]);
    assertLlmSpan(await onlyLlmSpan(sent), RESPONSE_SPAN);
  });

  test("the responses.parse() helper", async () => {
    const { at, sent } = createTestTrace();
    const client = wrapOpenAI(openAI(fakeApi(json(RESPONSE)).fetch), { agentTrace: at });

    const parsed = await client.responses.parse({ model: RESPONSES_MODEL, input: "Say hi" });

    assert.equal(parsed.output_text, "Hi from Responses");
    // The output the caller got: parse() adds `parsed` to each text part.
    const span = await onlyLlmSpan(sent);
    assertLlmSpan(span, { ...RESPONSE_SPAN, output: asJson(parsed.output) });
    assert.equal((span.output as Array<{ content: Array<{ parsed?: unknown }> }>)[0]?.content[0]?.parsed, null);
  });

  test("a response.failed event ends the span with status error", async () => {
    const { at, sent } = createTestTrace();
    const failed = {
      ...RESPONSE,
      status: "failed",
      output: [],
      error: { code: "server_error", message: "The model failed to respond" },
    };
    const events = [RESPONSE_EVENTS[0] as SseEvent, responseEvent("response.failed", { response: failed }, 1)];
    const client = wrapOpenAI(openAI(fakeApi(sse(events)).fetch), { agentTrace: at });

    const received = await readAll(
      await client.responses.create({ model: RESPONSES_MODEL, input: "Say hi", stream: true }),
    );

    assert.equal(received.length, 2);
    const span = await onlyLlmSpan(sent);
    assertLlmSpan(span, { ...RESPONSE_SPAN, status: "error", output: [] });
    assert.deepEqual(
      { type: span.error?.type, message: span.error?.message },
      { type: "server_error", message: "The model failed to respond" },
    );
  });
});

// --- Anthropic Messages ------------------------------------------------------

describe("anthropic messages.create", () => {
  test("non-streaming", async () => {
    const { at, sent } = createTestTrace();
    const api = fakeApi(json(MESSAGE));
    const client = wrapAnthropic(anthropic(api.fetch), { agentTrace: at });

    const reply = await client.messages.create(CLAUDE_REQUEST);

    assert.deepEqual(reply.content, MESSAGE.content);
    const span = await onlyLlmSpan(sent);
    assert.equal(span.name, `chat ${CLAUDE}`);
    assertLlmSpan(span, MESSAGE_SPAN);
    assert.deepEqual(span.input, CLAUDE_REQUEST);
  });

  test(".withResponse()", async () => {
    const { at, sent } = createTestTrace();
    const client = wrapAnthropic(anthropic(fakeApi(json(MESSAGE)).fetch), { agentTrace: at });

    const { data, response } = await client.messages.create(CLAUDE_REQUEST).withResponse();

    assert.equal(data.id, "msg_compat");
    assert.equal(response.status, 200);
    assertLlmSpan(await onlyLlmSpan(sent), MESSAGE_SPAN);
  });

  test(".asResponse(): the body is left for the caller; the span ends without output", async () => {
    const { at, sent } = createTestTrace();
    const client = wrapAnthropic(anthropic(fakeApi(json(MESSAGE)).fetch), { agentTrace: at });

    const response = await client.messages.create(CLAUDE_REQUEST).asResponse();

    assert.deepEqual(await response.json(), MESSAGE);
    assertLlmSpan(await onlyLlmSpan(sent), {
      provider: "anthropic",
      model: CLAUDE,
      inputTokens: undefined,
      outputTokens: undefined,
      output: undefined,
    });
  });

  test("a stream read with for await", async () => {
    const { at, sent } = createTestTrace();
    const client = wrapAnthropic(anthropic(fakeApi(sse(MESSAGE_EVENTS)).fetch), { agentTrace: at });

    const stream = await client.messages.create({ ...CLAUDE_REQUEST, stream: true });
    const events = await readAll(stream);

    assert.deepEqual(
      events.map((event) => event.type),
      MESSAGE_EVENTS.map((event) => event.event).filter((type) => type !== "ping"),
    );
    assertStreamedClaudeSpan(await onlyLlmSpan(sent));
  });

  test("a stream split with tee(), both branches read", async () => {
    const { at, sent } = createTestTrace();
    const client = wrapAnthropic(anthropic(fakeApi(sse(MESSAGE_EVENTS)).fetch), { agentTrace: at });

    const stream = await client.messages.create({ ...CLAUDE_REQUEST, stream: true });
    const [left, right] = stream.tee();
    const [leftEvents, rightEvents] = await Promise.all([readAll(left), readAll(right)]);

    assert.deepEqual(leftEvents, rightEvents);
    assert.equal(leftEvents.length, MESSAGE_EVENTS.length - 1);
    assertStreamedClaudeSpan(await onlyLlmSpan(sent));
  });

  test("the messages.stream() helper", async () => {
    const { at, sent } = createTestTrace();
    const client = wrapAnthropic(anthropic(fakeApi(sse(MESSAGE_EVENTS)).fetch), { agentTrace: at });

    const stream = client.messages.stream(CLAUDE_REQUEST);
    const texts: string[] = [];
    stream.on("text", (text) => texts.push(text));
    const final = await stream.finalMessage();

    assert.deepEqual(
      final.content.map((block) => (block.type === "text" ? block.text : block.type)),
      ["Hello there"],
    );
    assert.deepEqual(texts, ["Hello", " there"]);
    assertStreamedClaudeSpan(await onlyLlmSpan(sent));
  });
});

describe("anthropic beta.messages.create", () => {
  test("non-streaming", async () => {
    const { at, sent } = createTestTrace();
    const api = fakeApi(json(MESSAGE));
    const client = wrapAnthropic(anthropic(api.fetch), { agentTrace: at });

    const reply = await client.beta.messages.create({ ...CLAUDE_REQUEST, betas: ["context-management-2025-06-27"] });

    assert.equal(reply.id, "msg_compat");
    // The beta endpoint: the same URL, with the betas in a header.
    assert.equal(api.requests[0]?.url, "http://anthropic.test/v1/messages");
    assert.equal(api.requests[0]?.headers.get("anthropic-beta"), "context-management-2025-06-27");
    assertLlmSpan(await onlyLlmSpan(sent), MESSAGE_SPAN);
  });

  test("the beta.messages.stream() helper", async () => {
    const { at, sent } = createTestTrace();
    const client = wrapAnthropic(anthropic(fakeApi(sse(MESSAGE_EVENTS)).fetch), { agentTrace: at });

    const final = await client.beta.messages.stream(CLAUDE_REQUEST).finalMessage();

    assert.deepEqual(
      final.content.map((block) => (block.type === "text" ? block.text : block.type)),
      ["Hello there"],
    );
    assertStreamedClaudeSpan(await onlyLlmSpan(sent));
  });

  test("the beta tool runner: one llm span per turn, through beta.messages.create", async () => {
    const { at, sent } = createTestTrace();
    const toolUse = message(
      [{ type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Oslo" } }],
      "tool_use",
      "msg_turn_1",
    );
    const answer = message([{ type: "text", text: "It is 14°C in Oslo." }], "end_turn", "msg_turn_2");
    const api = fakeApi(json(toolUse), json(answer));
    const client = wrapAnthropic(anthropic(api.fetch), { agentTrace: at });
    const getWeather = betaTool({
      name: "get_weather",
      description: "Current weather for a city",
      inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      run: ({ city }) => `14°C in ${city}`,
    });

    const replies = await readAll(
      client.beta.messages.toolRunner({ ...CLAUDE_REQUEST, tools: [getWeather], max_iterations: 3 }),
    );

    assert.deepEqual(
      replies.map((reply) => reply.id),
      ["msg_turn_1", "msg_turn_2"],
    );
    const spans = await llmSpans(sent);
    assert.equal(spans.length, 2);
    assert.deepEqual(
      spans.map((span) => span.attributes?.["gen_ai.response.id"]),
      ["msg_turn_1", "msg_turn_2"],
    );
    assertLlmSpan(spans[0] as ExportedSpan, { ...MESSAGE_SPAN, output: { role: "assistant", content: toolUse.content } });
    assertLlmSpan(spans[1] as ExportedSpan, { ...MESSAGE_SPAN, output: { role: "assistant", content: answer.content } });
    // The second turn sent the tool's result back.
    const lastSent = (api.requests[1]?.body?.messages as Array<{ content: unknown }> | undefined)?.at(-1);
    assert.deepEqual(lastSent?.content, [
      { type: "tool_result", tool_use_id: "toolu_1", content: "14°C in Oslo" },
    ]);
  });
});

describe("anthropic beta tool runner, streaming", () => {
  /** One streamed turn whose only content block is `block`. */
  function streamedTurn(id: string, block: Record<string, unknown>, stopReason: string): () => Response {
    return sse([
      {
        event: "message_start",
        data: { type: "message_start", message: { ...message([], stopReason, id), stop_reason: null } },
      },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: block } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      {
        event: "message_delta",
        data: { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 6 } },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    ]);
  }

  // A known gap. The streaming runner calls beta.messages.create, takes
  // the raw response from the promise it returns (_responseProps()), and
  // parses it itself in BetaMessageThread. The returned promise is never
  // parsed, so its span never ends and is never sent. thread: false takes
  // the same path in @anthropic-ai/sdk 1.20.
  for (const thread of [undefined, false] as const) {
    test(
      `one llm span per turn (thread: ${String(thread)})`,
      { todo: "the streaming tool runner parses the raw response itself, so the traced promise is never parsed" },
      async () => {
        const { at, sent } = createTestTrace();
        const api = fakeApi(
          streamedTurn("msg_turn_1", { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Oslo" } }, "tool_use"),
          streamedTurn("msg_turn_2", { type: "text", text: "It is 14°C in Oslo." }, "end_turn"),
        );
        const client = wrapAnthropic(anthropic(api.fetch), { agentTrace: at });
        const getWeather = betaTool({
          name: "get_weather",
          description: "Current weather for a city",
          inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
          run: ({ city }) => `14°C in ${city}`,
        });

        const runner = client.beta.messages.toolRunner({
          ...CLAUDE_REQUEST,
          tools: [getWeather],
          stream: true,
          ...(thread === false ? { thread } : {}),
        });
        let turns = 0;
        for await (const stream of runner) {
          turns += 1;
          await stream.finalMessage();
        }

        // The runner itself works, wrapped or not.
        assert.equal(turns, 2);
        assert.equal(api.requests.length, 2);
        assert.equal((await llmSpans(sent)).length, 2);
      },
    );
  }
});
