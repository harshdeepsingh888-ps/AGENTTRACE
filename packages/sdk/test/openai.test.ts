import assert from "node:assert/strict";
import test from "node:test";

import { wrapOpenAI } from "../src/index";
import { STREAM_INCOMPLETE_ATTRIBUTE } from "../src/llm/common";
import {
  BadRequestError,
  createFakeOpenAI,
  FakeAPIPromise,
  FakeIteratorStream,
  FakeResource,
  FakeStream,
} from "./helpers/fake-llm";
import { createTestTrace, only } from "./helpers/test-trace";

const COMPLETION = {
  id: "chatcmpl-1",
  object: "chat.completion",
  model: "gpt-test-2026-01-01",
  choices: [
    { index: 0, message: { role: "assistant", content: "Hello!" }, finish_reason: "stop" },
  ],
  usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
};

function chunk(choices: unknown[], extra: Record<string, unknown> = {}) {
  return { id: "chatcmpl-2", object: "chat.completion.chunk", model: "gpt-test-2026-01-01", choices, ...extra };
}

const STREAM_CHUNKS = [
  chunk([{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]),
  chunk([{ index: 0, delta: { content: "Let me " }, finish_reason: null }]),
  chunk([{ index: 0, delta: { content: "check." }, finish_reason: null }]),
  chunk([
    {
      index: 0,
      delta: {
        tool_calls: [
          { index: 0, id: "call_1", type: "function", function: { name: "get_weather", arguments: "" } },
        ],
      },
      finish_reason: null,
    },
  ]),
  chunk([{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }, finish_reason: null }]),
  chunk([{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"Oslo"}' } }] }, finish_reason: null }]),
  chunk([{ index: 0, delta: {}, finish_reason: "tool_calls" }]),
  // With stream_options.include_usage, set by the caller: a last chunk with usage only.
  chunk([], { usage: { prompt_tokens: 40, completion_tokens: 17, total_tokens: 57 } }),
];

test("a call becomes an llm span: request as input, message as output, tokens, no cost", async () => {
  const { at, sent } = createTestTrace();
  const { client, completions } = createFakeOpenAI(() => COMPLETION);
  const openai = wrapOpenAI(client, { agentTrace: at });
  const controller = new AbortController();
  const params = {
    model: "gpt-test",
    messages: [{ role: "user", content: "Hi" }],
    temperature: 0.2,
    signal: controller.signal,
  };

  const result = await at.trace("agent", () =>
    openai.chat.completions.create(params, { headers: { "X-Secret": "s" }, timeout: 5000 }),
  );

  assert.equal(result, COMPLETION);
  assert.equal(completions.calls[0]?.params, params);
  const spans = await sent();
  const llm = only(spans, "chat gpt-test");
  assert.equal(llm.kind, "llm");
  assert.equal(llm.parentSpanId, only(spans, "agent").spanId);
  assert.equal(llm.provider, "openai");
  // The response names the exact model; the request only the alias.
  assert.equal(llm.model, "gpt-test-2026-01-01");
  assert.deepEqual(llm.input, {
    model: "gpt-test",
    messages: [{ role: "user", content: "Hi" }],
    temperature: 0.2,
  });
  assert.deepEqual(llm.output, { role: "assistant", content: "Hello!" });
  assert.equal(llm.inputTokens, 12);
  assert.equal(llm.outputTokens, 3);
  assert.equal(Object.prototype.hasOwnProperty.call(llm, "costUsd"), false);
  assert.deepEqual(llm.attributes, {
    "gen_ai.response.id": "chatcmpl-1",
    "gen_ai.response.finish_reasons": ["stop"],
  });
  assert.equal(llm.status, "ok");
});

test("the returned promise is the client's own APIPromise, withResponse() included", async () => {
  const { at, sent } = createTestTrace();
  const { client, completions } = createFakeOpenAI(() => COMPLETION);
  const openai = wrapOpenAI(client, { agentTrace: at });

  const promise = openai.chat.completions.create({ model: "gpt-test", messages: [] });

  assert.ok(promise instanceof FakeAPIPromise);
  assert.equal(promise, completions.calls[0]?.returned);
  const { data, response } = await promise.withResponse();
  assert.equal(data, COMPLETION);
  assert.equal(response.headers["x-request-id"], "req_123");
  assert.equal((await promise.asResponse()).status, 200);
  // Observing the promise did not parse the response a second time.
  assert.equal(promise.parseCount, 1);
  assert.equal((await sent()).length, 1);
});

test("an API error is recorded on the span and the same error reaches the caller", async () => {
  const { at, sent } = createTestTrace();
  const failure = new BadRequestError("messages: required");
  const { client } = createFakeOpenAI(() => failure);
  const openai = wrapOpenAI(client, { agentTrace: at });

  await assert.rejects(
    openai.chat.completions.create({ model: "gpt-test" }),
    (error) => error === failure,
  );

  const [llm] = await sent();
  assert.equal(llm?.status, "error");
  assert.equal(llm?.error?.type, "BadRequestError");
  assert.equal(llm?.error?.message, "messages: required");
});

test("a synchronous throw from create() is recorded and rethrown unchanged", async () => {
  const { at, sent } = createTestTrace();
  const failure = new TypeError("bad arguments");
  const client = {
    chat: {
      completions: {
        create(): never {
          throw failure;
        },
      },
    },
  };
  const openai = wrapOpenAI(client, { agentTrace: at });

  assert.throws(() => openai.chat.completions.create(), (error) => error === failure);
  const [llm] = await sent();
  assert.equal(llm?.status, "error");
  assert.equal(llm?.name, "chat");
});

test("a full stream: chunks pass through untouched, the message and usage are rebuilt", async () => {
  const { at, sent } = createTestTrace();
  const stream = new FakeStream(STREAM_CHUNKS);
  const { client, completions } = createFakeOpenAI(() => stream);
  const openai = wrapOpenAI(client, { agentTrace: at });
  const params = {
    model: "gpt-test",
    messages: [],
    stream: true,
    stream_options: { include_usage: true },
  };

  const returned = await openai.chat.completions.create(params);
  assert.equal(returned, stream);
  assert.ok(returned instanceof FakeStream);
  assert.ok(stream.controller instanceof AbortController);
  // The span stays open until the stream is consumed.
  assert.equal((await sent()).length, 0);

  const received: unknown[] = [];
  for await (const item of returned) {
    received.push(item);
  }

  assert.equal(received.length, STREAM_CHUNKS.length);
  received.forEach((item, index) => assert.equal(item, STREAM_CHUNKS[index]));
  assert.equal(completions.calls[0]?.params, params);
  const [llm] = await sent();
  assert.deepEqual(llm?.output, {
    role: "assistant",
    content: "Let me check.",
    tool_calls: [
      { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Oslo"}' } },
    ],
  });
  assert.equal(llm?.model, "gpt-test-2026-01-01");
  assert.equal(llm?.inputTokens, 40);
  assert.equal(llm?.outputTokens, 17);
  assert.deepEqual(llm?.attributes, {
    "gen_ai.response.id": "chatcmpl-2",
    "gen_ai.response.finish_reasons": ["tool_calls"],
  });
});

test("the wrapper does not ask for usage in streams: the request is passed as is", async () => {
  const { at, sent } = createTestTrace();
  const stream = new FakeStream(STREAM_CHUNKS.slice(0, 3));
  const { client, completions } = createFakeOpenAI(() => stream);
  const openai = wrapOpenAI(client, { agentTrace: at });
  const params = { model: "gpt-test", messages: [], stream: true };

  for await (const item of (await openai.chat.completions.create(params)) as FakeStream<unknown>) {
    assert.ok(item);
  }

  assert.deepEqual(completions.calls[0]?.params, { model: "gpt-test", messages: [], stream: true });
  const [llm] = await sent();
  assert.equal(llm?.inputTokens, undefined);
  assert.deepEqual(llm?.output, { role: "assistant", content: "Let me check." });
});

test("an abandoned stream ends the span as incomplete and closes the stream", async () => {
  const { at, sent } = createTestTrace();
  const stream = new FakeStream(STREAM_CHUNKS);
  const { client } = createFakeOpenAI(() => stream);
  const openai = wrapOpenAI(client, { agentTrace: at });

  let seen = 0;
  for await (const item of (await openai.chat.completions.create({
    model: "gpt-test",
    stream: true,
  })) as FakeStream<unknown>) {
    assert.ok(item);
    seen += 1;
    break;
  }

  assert.equal(seen, 1);
  assert.equal(stream.closed, true);
  const [llm] = await sent();
  assert.equal(llm?.status, "ok");
  assert.equal(llm?.attributes?.[STREAM_INCOMPLETE_ATTRIBUTE], true);
  assert.deepEqual(llm?.output, { role: "assistant", content: "" });
});

test("an error in the middle of a stream fails the span and reaches the caller unchanged", async () => {
  const { at, sent } = createTestTrace();
  const failure = new Error("connection reset");
  const { client } = createFakeOpenAI(() => new FakeStream([STREAM_CHUNKS[1], failure]));
  const openai = wrapOpenAI(client, { agentTrace: at });
  const stream = (await openai.chat.completions.create({ model: "gpt-test", stream: true })) as FakeStream<unknown>;

  await assert.rejects(
    (async () => {
      for await (const item of stream) {
        assert.ok(item);
      }
    })(),
    (error) => error === failure,
  );

  const [llm] = await sent();
  assert.equal(llm?.status, "error");
  assert.equal(llm?.error?.message, "connection reset");
  assert.deepEqual(llm?.output, { role: "assistant", content: "Let me " });
});

test("wrapping twice records each call once, and returns the same client", async () => {
  const { at, sent } = createTestTrace();
  const { client } = createFakeOpenAI(() => COMPLETION);

  const once = wrapOpenAI(client, { agentTrace: at });
  const twice = wrapOpenAI(once, { agentTrace: at });
  await twice.chat.completions.create({ model: "gpt-test" });

  assert.equal(twice, client);
  assert.equal((await sent()).length, 1);
});

test("the default AgentTrace is the latest created, looked up at call time", async () => {
  const { client } = createFakeOpenAI(() => COMPLETION);
  const openai = wrapOpenAI(client);
  const { at, sent } = createTestTrace();

  await at.trace("agent", () => openai.chat.completions.create({ model: "gpt-test" }));

  assert.equal(only(await sent(), "chat gpt-test").provider, "openai");
});

test("disabled or captureContent: false: calls pass through, content is not recorded", async () => {
  const disabled = createTestTrace({ enabled: false });
  const { client } = createFakeOpenAI(() => COMPLETION);
  const openai = wrapOpenAI(client, { agentTrace: disabled.at });
  assert.equal(await openai.chat.completions.create({ model: "gpt-test" }), COMPLETION);
  assert.equal((await disabled.sent()).length, 0);

  const private_ = createTestTrace({ captureContent: false });
  const fake = createFakeOpenAI(() => COMPLETION);
  const privateClient = wrapOpenAI(fake.client, { agentTrace: private_.at });
  await privateClient.chat.completions.create({ model: "gpt-test", messages: [{ content: "secret" }] });
  const [llm] = await private_.sent();
  assert.equal(Object.prototype.hasOwnProperty.call(llm, "input"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(llm, "output"), false);
  assert.equal(llm?.inputTokens, 12);
});

test("provider strings kept as attributes are cleaned and cut like labels", async () => {
  const { at, sent } = createTestTrace();
  const { client } = createFakeOpenAI(() => ({
    ...COMPLETION,
    id: "chatcmpl\u0000\uD800",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "r".repeat(1000) }],
  }));
  const openai = wrapOpenAI(client, { agentTrace: at });

  await openai.chat.completions.create({ model: "gpt-test" });

  const [llm] = await sent();
  assert.equal(llm?.attributes?.["gen_ai.response.id"], "chatcmpl��");
  const [reason] = llm?.attributes?.["gen_ai.response.finish_reasons"] as string[];
  assert.equal(reason?.length, 256);
  assert.ok(reason?.endsWith("…"));
});

const STREAMED_MESSAGE = {
  role: "assistant",
  content: "Let me check.",
  tool_calls: [
    { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Oslo"}' } },
  ],
};

async function readAll(iterable: AsyncIterable<unknown>): Promise<unknown[]> {
  const items: unknown[] = [];
  for await (const item of iterable) {
    items.push(item);
  }
  return items;
}

test("a stream read through its own iterator property: tee() feeds the span once", async () => {
  const { at, sent } = createTestTrace();
  const stream = new FakeIteratorStream(STREAM_CHUNKS);
  const before = Object.getOwnPropertyDescriptor(stream, "iterator");
  const { client } = createFakeOpenAI(() => stream);
  const openai = wrapOpenAI(client, { agentTrace: at });

  const returned = await openai.chat.completions.create({ model: "gpt-test", messages: [], stream: true });
  assert.equal(returned, stream);
  assert.ok(returned instanceof FakeIteratorStream);
  const after = Object.getOwnPropertyDescriptor(stream, "iterator");
  assert.deepEqual(
    { enumerable: after?.enumerable, writable: after?.writable, configurable: after?.configurable },
    { enumerable: before?.enumerable, writable: before?.writable, configurable: before?.configurable },
  );

  const [left, right] = (returned as FakeIteratorStream<unknown>).tee();
  const [leftItems, rightItems] = await Promise.all([readAll(left), readAll(right)]);

  assert.deepEqual(leftItems, STREAM_CHUNKS);
  assert.deepEqual(rightItems, STREAM_CHUNKS);
  const spans = await sent();
  assert.equal(spans.length, 1);
  assert.deepEqual(spans[0]?.output, STREAMED_MESSAGE);
  assert.equal(spans[0]?.outputTokens, 17);
});

test("only the first iterator of a stream is instrumented", async () => {
  const { at, sent } = createTestTrace();
  const stream = new FakeIteratorStream(STREAM_CHUNKS);
  const openai = wrapOpenAI(createFakeOpenAI(() => stream).client, { agentTrace: at });
  await openai.chat.completions.create({ model: "gpt-test", messages: [], stream: true });

  const first = stream.iterator();
  const second = stream.iterator();
  while ((await second.next()).done !== true) {
    // Reading the second iterator records nothing.
  }
  assert.equal((await sent()).length, 0);

  while ((await first.next()).done !== true) {
    // The first one ends the span.
  }
  const spans = await sent();
  assert.equal(spans.length, 1);
  assert.deepEqual(spans[0]?.output, STREAMED_MESSAGE);
});

test("a stream whose iterator property cannot be replaced is traced through Symbol.asyncIterator", async () => {
  const { at, sent } = createTestTrace();
  const stream = new FakeIteratorStream(STREAM_CHUNKS, { locked: true });
  const openai = wrapOpenAI(createFakeOpenAI(() => stream).client, { agentTrace: at });

  const returned = await openai.chat.completions.create({ model: "gpt-test", messages: [], stream: true });
  const items = await readAll(returned as AsyncIterable<unknown>);

  assert.deepEqual(items, STREAM_CHUNKS);
  const spans = await sent();
  assert.equal(spans.length, 1);
  assert.deepEqual(spans[0]?.output, STREAMED_MESSAGE);
});

const RESPONSE = {
  id: "resp_1",
  object: "response",
  status: "completed",
  model: "gpt-test-2026-01-01",
  output: [
    { type: "function_call", id: "fc_1", call_id: "call_1", name: "get_weather", arguments: '{"city":"Oslo"}' },
  ],
  usage: { input_tokens: 30, output_tokens: 8, total_tokens: 38 },
  incomplete_details: null,
  error: null,
};

test("responses.create: the response's output items, model and tokens", async () => {
  const { at, sent } = createTestTrace();
  const { client, responses } = createFakeOpenAI(() => RESPONSE);
  const openai = wrapOpenAI(client, { agentTrace: at });
  const params = { model: "gpt-test", input: "Weather in Oslo?", tools: [] };

  const returned = openai.responses.create(params);
  assert.equal(returned, responses.calls[0]?.returned);
  assert.equal(await returned, RESPONSE);

  const [span] = await sent();
  assert.equal(span?.name, "chat gpt-test");
  assert.equal(span?.provider, "openai");
  assert.equal(span?.status, "ok");
  assert.deepEqual(span?.input, params);
  assert.deepEqual(span?.output, RESPONSE.output);
  assert.equal(span?.model, "gpt-test-2026-01-01");
  assert.equal(span?.inputTokens, 30);
  assert.equal(span?.outputTokens, 8);
  assert.deepEqual(span?.attributes, {
    "gen_ai.response.id": "resp_1",
    "gen_ai.response.finish_reasons": ["completed"],
  });
});

test("responses.create: an incomplete response keeps its reason; a failed one is an error span", async () => {
  const { at, sent } = createTestTrace();
  const incomplete = { ...RESPONSE, status: "incomplete", incomplete_details: { reason: "max_output_tokens" } };
  const failed = { ...RESPONSE, status: "failed", output: [], error: { code: "server_error", message: "Boom" } };
  const replies = [incomplete, failed];
  const openai = wrapOpenAI(createFakeOpenAI(() => replies.shift()).client, { agentTrace: at });

  assert.equal(await openai.responses.create({ model: "gpt-test", input: "a" }), incomplete);
  // The caller still gets the failed response as the API returned it.
  assert.equal(await openai.responses.create({ model: "gpt-test", input: "b" }), failed);

  const [first, second] = await sent();
  assert.equal(first?.status, "ok");
  assert.deepEqual(first?.attributes?.["gen_ai.response.finish_reasons"], ["max_output_tokens"]);
  assert.equal(second?.status, "error");
  assert.deepEqual({ type: second?.error?.type, message: second?.error?.message }, { type: "server_error", message: "Boom" });
});

test("responses.create streaming: the final event's response; abandoned, the text so far", async () => {
  const { at, sent } = createTestTrace();
  const started = { ...RESPONSE, status: "in_progress", output: [], usage: null };
  const events = [
    { type: "response.created", sequence_number: 0, response: started },
    { type: "response.output_text.delta", sequence_number: 1, delta: "Sun" },
    { type: "response.output_text.delta", sequence_number: 2, delta: "ny" },
    { type: "response.completed", sequence_number: 3, response: RESPONSE },
  ];
  const openai = wrapOpenAI(createFakeOpenAI(() => new FakeStream(events)).client, { agentTrace: at });

  const full = await openai.responses.create({ model: "gpt-test", input: "a", stream: true });
  assert.deepEqual(await readAll(full as AsyncIterable<unknown>), events);

  const abandoned = await openai.responses.create({ model: "gpt-test", input: "b", stream: true });
  let read = 0;
  for await (const _ of abandoned as AsyncIterable<unknown>) {
    read += 1;
    if (read === 3) {
      break;
    }
  }

  const [complete, cut] = await sent();
  assert.deepEqual(complete?.output, RESPONSE.output);
  assert.equal(complete?.inputTokens, 30);
  assert.equal(complete?.attributes?.[STREAM_INCOMPLETE_ATTRIBUTE], undefined);
  assert.equal(cut?.output, "Sunny");
  assert.equal(cut?.model, "gpt-test-2026-01-01");
  assert.equal(cut?.inputTokens, undefined);
  assert.equal(cut?.attributes?.[STREAM_INCOMPLETE_ATTRIBUTE], true);
});

test("a client without responses, or with a frozen resource, is left untraced and working", async () => {
  const { at, sent } = createTestTrace();
  const completions = Object.freeze(new FakeResource(() => COMPLETION));
  const client = { chat: { completions } };

  assert.equal(wrapOpenAI(client, { agentTrace: at }), client);
  assert.equal(await client.chat.completions.create({ model: "gpt-test" }), COMPLETION);
  assert.equal((await sent()).length, 0);
});

test("a promise derived with _thenUnwrap(), as the parse() helpers make, is traced once", async () => {
  const { at, sent } = createTestTrace();
  const { client } = createFakeOpenAI(() => COMPLETION);
  const openai = wrapOpenAI(client, { agentTrace: at });

  const promise = openai.chat.completions.create({ model: "gpt-test", messages: [] }) as FakeAPIPromise<typeof COMPLETION>;
  const derived = promise._thenUnwrap((completion) => ({ ...completion, parsed: true }));

  assert.deepEqual(await derived, { ...COMPLETION, parsed: true });
  // The wrapper did not parse the original promise itself.
  assert.equal(promise.parseCount, 0);
  const spans = await sent();
  assert.equal(spans.length, 1);
  assert.equal(spans[0]?.status, "ok");
  assert.equal(spans[0]?.outputTokens, 3);
});

test("asResponse() before any parse: the span ends without output, and nothing is parsed", async () => {
  const { at, sent } = createTestTrace();
  const { client } = createFakeOpenAI(() => COMPLETION);
  const openai = wrapOpenAI(client, { agentTrace: at });

  const promise = openai.chat.completions.create({ model: "gpt-test", messages: [] }) as FakeAPIPromise<unknown>;
  const response = await promise.asResponse();

  assert.equal(response.status, 200);
  assert.equal(response.body, COMPLETION);
  assert.equal(promise.parseCount, 0);
  const spans = await sent();
  assert.equal(spans.length, 1);
  assert.equal(spans[0]?.status, "ok");
  assert.equal(spans[0]?.output, undefined);
  assert.equal(spans[0]?.model, "gpt-test");
});

test("a call whose result is never read sends no span, and is not parsed", async () => {
  const { at, sent } = createTestTrace();
  const { client, completions } = createFakeOpenAI(() => COMPLETION);
  const openai = wrapOpenAI(client, { agentTrace: at });

  void openai.chat.completions.create({ model: "gpt-test", messages: [] });
  // Long enough for the response to arrive.
  await new Promise((resolve) => setImmediate(resolve));

  // Reading the body is left to the caller, so a span needs the caller to read the result.
  assert.equal(completions.calls[0]?.returned.parseCount, 0);
  assert.equal((await sent()).length, 0);
});
