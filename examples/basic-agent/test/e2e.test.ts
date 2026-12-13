import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";

import { createAgentTrace } from "@agenttrace/sdk";
import { Pool } from "pg";

import { createApp } from "../../../packages/server/src/app";
import { DEFAULT_INGEST_MAX_BODY_BYTES } from "../../../packages/server/src/config/limits";
import { runMigrations } from "../../../packages/server/src/config/migrate";
import { generateApiKey } from "../../../packages/server/src/modules/auth/api-keys";
import { createApiKeysRepository } from "../../../packages/server/src/modules/auth/api-keys.repo";
import { findProjectIdByApiKey } from "../../../packages/server/src/modules/auth/api-keys.service";
import { createTracingRepository } from "../../../packages/server/src/modules/tracing/tracing.repo";
import {
  getCassette,
  getDiff,
  getSpan,
  getTraceDetail,
  getTraceOutline,
  ingestSpans,
  listTraces,
} from "../../../packages/server/src/modules/tracing/tracing.service";
import type { SpanNode, TraceDetail } from "../../../packages/server/src/modules/tracing/types";
import { MODEL, runAgent } from "../src/agent";
import { createFakeOpenAI, FAKE_MODEL_VERSION, FAKE_USAGE } from "../src/fake-openai";

/**
 * The whole path: the example agent, the SDK sending over real HTTP, the
 * server app in this process, and PostgreSQL. Runs only when
 * TEST_DATABASE_URL is set; every repository is built on a pool for that
 * database, so nothing reaches DATABASE_URL.
 */
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || undefined;
const SKIP_REASON =
  "TEST_DATABASE_URL is not set: skipping the end-to-end test " +
  "(set it to a disposable database to run it)";

describe("the example agent, end to end", { skip: TEST_DATABASE_URL === undefined ? SKIP_REASON : false }, () => {
  let pool: Pool;
  let server: Server;
  let baseUrl: string;
  let apiKey: string;

  before(async () => {
    await runMigrations(TEST_DATABASE_URL);
    pool = new Pool({ connectionString: TEST_DATABASE_URL });
    const tracing = { repository: createTracingRepository(pool) };
    const apiKeys = { repository: createApiKeysRepository(pool) };

    const generated = generateApiKey();
    await apiKeys.repository.createApiKey(`e2e-${randomUUID()}`, {
      keyHash: generated.keyHash,
      keyPrefix: generated.keyPrefix,
    });
    apiKey = generated.key;

    const app = createApp({
      v1: {
        findProjectIdByApiKey: (key) => findProjectIdByApiKey(key, apiKeys),
        ingestSpans: (projectId, spans) => ingestSpans(projectId, spans, tracing),
        listTraces: (projectId, query) => listTraces(projectId, query, tracing),
        getTraceDetail: (projectId, traceId) => getTraceDetail(projectId, traceId, tracing),
        getTraceOutline: (projectId, traceId) => getTraceOutline(projectId, traceId, tracing),
        getSpan: (projectId, traceId, spanId) => getSpan(projectId, traceId, spanId, tracing),
        getCassette: (projectId, traceId) => getCassette(projectId, traceId, tracing),
        getDiff: (projectId, base, head) => getDiff(projectId, base, head, tracing),
        ingestMaxBodyBytes: DEFAULT_INGEST_MAX_BODY_BYTES,
      },
    });
    server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    await pool?.end();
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
