import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { createAgentTrace } from "@agenttrace/sdk";

import type { SpanNode, TraceDetail } from "../../../packages/server/src/modules/tracing/types";
import { MODEL, runAgent } from "../src/agent";
import { createFakeOpenAI, FAKE_MODEL_VERSION, FAKE_USAGE } from "../src/fake-openai";
import { SKIP_REASON, startTestServer, TEST_DATABASE_URL, type TestServer } from "./harness";

/**
 * The whole path: the example agent, the SDK sending over real HTTP, the
 * server app in this process, and PostgreSQL. Runs only when
 * TEST_DATABASE_URL is set (see harness.ts).
 */
describe("the example agent, end to end", { skip: TEST_DATABASE_URL === undefined ? SKIP_REASON : false }, () => {
  let server: TestServer;
  let baseUrl: string;
  let apiKey: string;

  before(async () => {
    server = await startTestServer(TEST_DATABASE_URL ?? "");
    ({ baseUrl, apiKey } = server);
  });

  after(async () => {
    await server?.close();
  });

  test("the trace reads back with its tree, statuses, token totals and order", async () => {
    const at = createAgentTrace({ apiKey, baseUrl });
    const { traceId, answer } = await runAgent(at, createFakeOpenAI());
    await at.shutdown();
    assert.deepEqual(at.stats(), { queuedSpans: 0, exportedSpans: 5, droppedSpans: 0 });

    const response = await fetch(`${baseUrl}/v1/traces/${traceId}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    assert.equal(response.status, 200);
    const detail = (await response.json()) as TraceDetail;

    assert.deepEqual(
      {
        name: detail.trace.name,
        status: detail.trace.status,
        spanCount: detail.trace.spanCount,
        errorCount: detail.trace.errorCount,
        inputTokens: detail.trace.inputTokens,
        outputTokens: detail.trace.outputTokens,
        costUsd: detail.trace.costUsd,
      },
      {
        name: "weather-agent",
        status: "ok",
        spanCount: 5,
        errorCount: 1,
        inputTokens: FAKE_USAGE[0].prompt_tokens + FAKE_USAGE[1].prompt_tokens,
        outputTokens: FAKE_USAGE[0].completion_tokens + FAKE_USAGE[1].completion_tokens,
        costUsd: null,
      },
    );

    assert.equal(detail.orphans.length, 0);
    assert.equal(detail.spans.length, 1);
    const root = detail.spans[0] as SpanNode;
    assert.deepEqual([root.kind, root.name, root.status], ["agent", "weather-agent", "ok"]);
    assert.deepEqual(root.output, { answer });

    // Siblings in the order they ran, each a leaf.
    assert.deepEqual(
      root.children.map((child) => [child.kind, child.name, child.status, child.children.length]),
      [
        ["llm", `chat ${MODEL}`, "ok", 0],
        ["tool", "get_weather", "error", 0],
        ["tool", "get_weather", "ok", 0],
        ["llm", `chat ${MODEL}`, "ok", 0],
      ],
    );
    const [firstLlm, failedTool] = root.children;
    assert.deepEqual(
      [firstLlm?.provider, firstLlm?.model, firstLlm?.inputTokens, firstLlm?.outputTokens],
      ["openai", FAKE_MODEL_VERSION, FAKE_USAGE[0].prompt_tokens, FAKE_USAGE[0].completion_tokens],
    );
    assert.equal(failedTool?.error?.type, "WeatherTimeoutError");
  });
});
