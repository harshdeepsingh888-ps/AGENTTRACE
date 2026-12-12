import assert from "node:assert/strict";
import test from "node:test";

import { wrapOpenAI } from "../src/index";
import { STREAM_INCOMPLETE_ATTRIBUTE } from "../src/llm/common";
import {
  BadRequestError,
  createFakeOpenAI,
  FakeAPIPromise,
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
