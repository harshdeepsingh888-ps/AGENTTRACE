import assert from "node:assert/strict";
import test from "node:test";

import { createAgentTrace } from "@agenttrace/sdk";

import { MODEL, runAgent } from "../src/agent";
import { createFakeOpenAI, FAKE_MODEL_VERSION, FAKE_USAGE } from "../src/fake-openai";
import { captureTransport } from "./capture";

test("the agent records agent → llm → tool (fails) → tool (retried) → llm", async () => {
  const transport = captureTransport();
  const at = createAgentTrace({
    apiKey: "at_example_test",
    baseUrl: "http://agenttrace.test",
    fetch: transport.fetch,
  });

  const { traceId, answer } = await runAgent(at, createFakeOpenAI());
  await at.shutdown();

  assert.match(traceId, /^[0-9a-f]{32}$/);
  assert.equal(answer, "It's 14°C with light rain in Oslo, so yes, take an umbrella.");
  const spans = [...transport.spans].sort((a, b) => a.sequence - b.sequence);
  assert.deepEqual(
    spans.map((span) => [span.kind, span.name, span.status]),
    [
      ["agent", "weather-agent", "ok"],
      ["llm", `chat ${MODEL}`, "ok"],
      ["tool", "get_weather", "error"],
      ["tool", "get_weather", "ok"],
      ["llm", `chat ${MODEL}`, "ok"],
    ],
  );

  const [root, firstLlm, failedTool, retriedTool, secondLlm] = spans;
  assert.ok(root && firstLlm && failedTool && retriedTool && secondLlm);
  assert.ok(spans.every((span) => span.traceId === traceId));
  assert.equal(root.parentSpanId, undefined);
  assert.ok(spans.slice(1).every((span) => span.parentSpanId === root.spanId));
  assert.deepEqual(root.input, { question: "Do I need an umbrella in Oslo today?" });
  assert.deepEqual(root.output, { answer });

  assert.equal(firstLlm.model, FAKE_MODEL_VERSION);
  assert.equal(firstLlm.provider, "openai");
  assert.equal(firstLlm.inputTokens, FAKE_USAGE[0].prompt_tokens);
  assert.equal(secondLlm.outputTokens, FAKE_USAGE[1].completion_tokens);

  assert.deepEqual(failedTool.input, ["Oslo"]);
  assert.equal(failedTool.error?.type, "WeatherTimeoutError");
  assert.deepEqual(retriedTool.output, { city: "Oslo", temperatureC: 14, conditions: "light rain" });
});

test("without an API key the agent still runs, and nothing is sent", async () => {
  const transport = captureTransport();
  const at = createAgentTrace({ apiKey: "", fetch: transport.fetch, logger: () => {} });

  const { traceId, answer } = await runAgent(at, createFakeOpenAI());
  await at.shutdown();

  assert.match(answer, /umbrella/);
  assert.equal(traceId, "0".repeat(32));
  assert.equal(transport.spans.length, 0);
});
