import assert from "node:assert/strict";
import test from "node:test";

import { wrapAnthropic } from "../src/index";
import { STREAM_INCOMPLETE_ATTRIBUTE } from "../src/llm/common";
import {
  createFakeAnthropic,
  FakeAPIError,
  FakeAPIPromise,
  FakeResource,
  FakeStream,
} from "./helpers/fake-llm";
import { createTestTrace, only } from "./helpers/test-trace";

const MESSAGE = {
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-test-1-20260101",
  content: [{ type: "text", text: "Hello!" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: {
    input_tokens: 10,
    output_tokens: 4,
    cache_read_input_tokens: 5,
    cache_creation_input_tokens: 2,
  },
};

const STREAM_EVENTS = [
  {
    type: "message_start",
    message: {
      id: "msg_2",
      type: "message",
      role: "assistant",
      model: "claude-test-1-20260101",
      content: [],
      stop_reason: null,
      usage: { input_tokens: 30, output_tokens: 1 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Let me " } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "check." } },
  { type: "content_block_stop", index: 0 },
  {
    type: "content_block_start",
    index: 1,
    content_block: { type: "tool_use", id: "toolu_1", name: "get_weather", input: {} },
  },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"city":' } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"Oslo"}' } },
  { type: "content_block_stop", index: 1 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 25 } },
  { type: "message_stop" },
];

test("a call becomes an llm span; cached prompt tokens count as input tokens", async () => {
  const { at, sent } = createTestTrace();
  const { client, messages } = createFakeAnthropic(() => MESSAGE);
  const anthropic = wrapAnthropic(client, { agentTrace: at });
  const params = { model: "claude-test-1", max_tokens: 100, messages: [{ role: "user", content: "Hi" }] };

  const result = await at.trace("agent", () => anthropic.messages.create(params));

  assert.equal(result, MESSAGE);
  assert.equal(messages.calls[0]?.params, params);
  const spans = await sent();
  const llm = only(spans, "chat claude-test-1");
  assert.equal(llm.kind, "llm");
  assert.equal(llm.provider, "anthropic");
  assert.equal(llm.model, "claude-test-1-20260101");
  assert.equal(llm.parentSpanId, only(spans, "agent").spanId);
  assert.deepEqual(llm.input, params);
  assert.deepEqual(llm.output, { role: "assistant", content: [{ type: "text", text: "Hello!" }] });
  assert.equal(llm.inputTokens, 17);
  assert.equal(llm.outputTokens, 4);
  assert.equal(llm.costUsd, undefined);
  assert.deepEqual(llm.attributes, {
    "gen_ai.response.id": "msg_1",
    "gen_ai.usage.cache_read.input_tokens": 5,
    "gen_ai.usage.cache_creation.input_tokens": 2,
    "gen_ai.response.finish_reasons": ["end_turn"],
  });
});

test("the returned promise is the client's own APIPromise, withResponse() included", async () => {
  const { at, sent } = createTestTrace();
  const { client, messages } = createFakeAnthropic(() => MESSAGE);
  const anthropic = wrapAnthropic(client, { agentTrace: at });

  const promise = anthropic.messages.create({ model: "claude-test-1", max_tokens: 10, messages: [] });

  assert.ok(promise instanceof FakeAPIPromise);
  assert.equal(promise, messages.calls[0]?.returned);
  const { data, response } = await promise.withResponse();
  assert.equal(data, MESSAGE);
  assert.equal(response.status, 200);
  assert.equal(promise.parseCount, 1);
  assert.equal((await sent()).length, 1);
});

test("an API error is recorded and the same error reaches the caller", async () => {
  const { at, sent } = createTestTrace();
  const overloaded = new FakeAPIError(529, "Overloaded");
  const { client } = createFakeAnthropic(() => overloaded);
  const anthropic = wrapAnthropic(client, { agentTrace: at });

  await assert.rejects(
    anthropic.messages.create({ model: "claude-test-1", max_tokens: 10, messages: [] }),
    (error) => error === overloaded,
  );

  const [llm] = await sent();
  assert.equal(llm?.status, "error");
  assert.deepEqual(
    { type: llm?.error?.type, message: llm?.error?.message },
    { type: "FakeAPIError", message: "Overloaded" },
  );
});

test("a full stream: events pass through untouched, text and tool input are rebuilt", async () => {
  const { at, sent } = createTestTrace();
  const stream = new FakeStream(STREAM_EVENTS);
  const { client } = createFakeAnthropic(() => stream);
  const anthropic = wrapAnthropic(client, { agentTrace: at });

  const returned = (await anthropic.messages.create({
    model: "claude-test-1",
    max_tokens: 100,
    messages: [],
    stream: true,
  })) as FakeStream<unknown>;
  assert.equal(returned, stream);

  const received: unknown[] = [];
  for await (const event of returned) {
    received.push(event);
  }

  received.forEach((event, index) => assert.equal(event, STREAM_EVENTS[index]));
  const [llm] = await sent();
  assert.deepEqual(llm?.output, {
    role: "assistant",
    content: [
      { type: "text", text: "Let me check." },
      // The input parsed, and the text as streamed, which replay sends again.
      {
        type: "tool_use",
        id: "toolu_1",
        name: "get_weather",
        input: { city: "Oslo" },
        "agenttrace.input_json": '{"city":"Oslo"}',
      },
    ],
  });
  assert.equal(llm?.inputTokens, 30);
  assert.equal(llm?.outputTokens, 25);
  assert.equal(llm?.model, "claude-test-1-20260101");
  assert.deepEqual(llm?.attributes, {
    "gen_ai.response.id": "msg_2",
    "gen_ai.response.finish_reasons": ["tool_use"],
  });
});

test("an abandoned stream ends the span as incomplete, keeping a cut-off tool input as text", async () => {
  const { at, sent } = createTestTrace();
  const stream = new FakeStream(STREAM_EVENTS);
  const { client } = createFakeAnthropic(() => stream);
  const anthropic = wrapAnthropic(client, { agentTrace: at });

  const returned = (await anthropic.messages.create({
    model: "claude-test-1",
    max_tokens: 100,
    messages: [],
    stream: true,
  })) as FakeStream<unknown>;
  let seen = 0;
  for await (const event of returned) {
    assert.ok(event);
    seen += 1;
    if (seen === 7) {
      break;
    }
  }

  assert.equal(stream.closed, true);
  const [llm] = await sent();
  assert.equal(llm?.status, "ok");
  assert.equal(llm?.attributes?.[STREAM_INCOMPLETE_ATTRIBUTE], true);
  assert.deepEqual(llm?.output, {
    role: "assistant",
    content: [
      { type: "text", text: "Let me check." },
      { type: "tool_use", id: "toolu_1", name: "get_weather", input: '{"city":', "agenttrace.input_json": '{"city":' },
    ],
  });
  assert.equal(llm?.inputTokens, 30);
  assert.equal(llm?.outputTokens, 1);
});

test("an error event mid-stream fails the span and reaches the caller unchanged", async () => {
  const { at, sent } = createTestTrace();
  const failure = new FakeAPIError(500, "stream interrupted");
  const { client } = createFakeAnthropic(() => new FakeStream([STREAM_EVENTS[0], failure]));
  const anthropic = wrapAnthropic(client, { agentTrace: at });
  const stream = (await anthropic.messages.create({
    model: "claude-test-1",
    max_tokens: 10,
    messages: [],
    stream: true,
  })) as FakeStream<unknown>;

  await assert.rejects(
    (async () => {
      for await (const event of stream) {
        assert.ok(event);
      }
    })(),
    (error) => error === failure,
  );

  const [llm] = await sent();
  assert.equal(llm?.status, "error");
  assert.equal(llm?.error?.message, "stream interrupted");
});

test("wrapping twice records each call once", async () => {
  const { at, sent } = createTestTrace();
  const { client } = createFakeAnthropic(() => MESSAGE);

  const anthropic = wrapAnthropic(wrapAnthropic(client, { agentTrace: at }), { agentTrace: at });
  await anthropic.messages.create({ model: "claude-test-1", max_tokens: 10, messages: [] });

  assert.equal(anthropic, client);
  assert.equal((await sent()).length, 1);
});

test("beta.messages.create is traced like messages.create", async () => {
  const { at, sent } = createTestTrace();
  const { client, betaMessages } = createFakeAnthropic(() => MESSAGE);
  const anthropic = wrapAnthropic(client, { agentTrace: at });
  const params = { model: "claude-test", max_tokens: 64, messages: [], betas: ["some-beta"] };

  const returned = anthropic.beta.messages.create(params);
  assert.equal(returned, betaMessages.calls[0]?.returned);
  assert.equal(await returned, MESSAGE);

  const [span] = await sent();
  assert.equal(span?.name, "chat claude-test");
  assert.equal(span?.provider, "anthropic");
  assert.deepEqual(span?.input, params);
  assert.deepEqual(span?.output, { role: "assistant", content: MESSAGE.content });
  assert.equal(span?.inputTokens, 17);
  assert.equal(span?.outputTokens, 4);
});

test("a client without beta is wrapped as before", async () => {
  const { at, sent } = createTestTrace();
  const messages = new FakeResource(() => MESSAGE);
  const client = { messages };

  assert.equal(wrapAnthropic(client, { agentTrace: at }), client);
  await client.messages.create({ model: "claude-test" });
  assert.equal((await sent()).length, 1);
});
