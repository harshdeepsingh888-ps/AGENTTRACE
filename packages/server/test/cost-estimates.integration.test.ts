import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import { Pool } from "pg";

import { createApp } from "../src/app";
import { runMigrations } from "../src/config/migrate";
import { generateApiKey } from "../src/modules/auth/api-keys";
import { createApiKeysRepository } from "../src/modules/auth/api-keys.repo";
import { findProjectIdByApiKey } from "../src/modules/auth/api-keys.service";
import { loadPricing, type PricingEnv } from "../src/modules/pricing/pricing.config";
import { createTracingRepository } from "../src/modules/tracing/tracing.repo";
import { getDiff, getSpan, getTraceDetail, ingestSpans } from "../src/modules/tracing/tracing.service";

/**
 * Cost estimation end to end: POST /v1/spans and POST /otlp/v1/traces
 * through the service and the real repository, read back over the API.
 * Needs TEST_DATABASE_URL, like tracing.integration.test.ts.
 */
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || undefined;

interface SpanJson {
  spanId: string;
  costUsd: number | null;
  costSource: string | null;
  children: SpanJson[];
}

interface TraceJson {
  trace: { costUsd: number | null; costSource: string | null };
  spans: SpanJson[];
}

function newTraceId(): string {
  return randomUUID().replaceAll("-", "");
}

function flatten(spans: SpanJson[]): Map<string, SpanJson> {
  const byId = new Map<string, SpanJson>();
  const stack = [...spans];
  while (stack.length > 0) {
    const span = stack.pop() as SpanJson;
    byId.set(span.spanId, span);
    stack.push(...span.children);
  }
  return byId;
}

/** A /v1/spans span; LLM fields as the SDKs send them. */
function span(traceId: string, spanId: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    traceId,
    spanId,
    parentSpanId: spanId === "a000000000000001" ? undefined : "a000000000000001",
    name: spanId,
    kind: "llm",
    status: "ok",
    startTime: "2026-03-01T10:00:00.000Z",
    endTime: "2026-03-01T10:00:01.000Z",
    ...fields,
  };
}

const MINI = { model: "gpt-4o-mini", provider: "openai", inputTokens: 166, outputTokens: 39 };
/** 166 × $0.15 + 39 × $0.60 per million tokens, gpt-4o-mini's list price. */
const MINI_COST = 0.0000483;

describe(
  "cost estimates on PostgreSQL",
  { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set: skipping the PostgreSQL cost tests" : false },
  () => {
    let pool: Pool;
    let key: string;
    const closers: Array<() => Promise<void>> = [];
    let tempDir: string;

    /** An API server with the pricing `env` configures, as server.ts builds it. */
    async function startServer(env: PricingEnv) {
      const pricing = loadPricing(env);
      const tracing = { repository: createTracingRepository(pool), estimateCosts: pricing.estimateCosts };
      const apiKeys = { repository: createApiKeysRepository(pool) };
      const notUsed = () => Promise.reject(new Error("not used"));
      const server = createApp({
        v1: {
          findProjectIdByApiKey: (candidate) => findProjectIdByApiKey(candidate, apiKeys),
          ingestSpans: (projectId, spans) => ingestSpans(projectId, spans, tracing),
          listTraces: notUsed,
          getTraceDetail: (projectId, traceId) => getTraceDetail(projectId, traceId, tracing),
          getTraceOutline: notUsed,
          getSpan: (projectId, traceId, spanId) => getSpan(projectId, traceId, spanId, tracing),
          getCassette: notUsed,
          getDiff: (projectId, base, head) => getDiff(projectId, base, head, tracing),
          pricing: pricing.info,
          ingestMaxBodyBytes: 5 * 1024 * 1024,
        },
      }).listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", resolve));
      closers.push(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      });
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };

      return {
        async postSpans(spans: Array<Record<string, unknown>>): Promise<void> {
          const response = await fetch(`${baseUrl}/v1/spans`, { method: "POST", headers, body: JSON.stringify({ spans }) });
          assert.equal(response.status, 200, await response.clone().text());
        },
        async postOtlp(body: unknown): Promise<void> {
          const response = await fetch(`${baseUrl}/otlp/v1/traces`, { method: "POST", headers, body: JSON.stringify(body) });
          assert.equal(response.status, 200, await response.clone().text());
          assert.deepEqual(await response.json(), {});
        },
        async get<T>(pathname: string): Promise<T> {
          const response = await fetch(`${baseUrl}${pathname}`, { headers });
          assert.equal(response.status, 200, await response.clone().text());
          return (await response.json()) as T;
        },
      };
    }

    before(async () => {
      const url = TEST_DATABASE_URL ?? "";
      await runMigrations(url);
      pool = new Pool({ connectionString: url });
      const generated = generateApiKey();
      await createApiKeysRepository(pool).createApiKey(`costs-${randomUUID()}`, {
        keyHash: generated.keyHash,
        keyPrefix: generated.keyPrefix,
      });
      key = generated.key;
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agenttrace-prices-"));
    });
    after(async () => {
      for (const close of closers) {
        await close();
      }
      await pool.end();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test("/v1/spans: an LLM span without a cost is estimated; a reported cost is kept as sent", async () => {
      const api = await startServer({});
      const traceId = newTraceId();
      await api.postSpans([
        span(traceId, "a000000000000001", { kind: "agent", endTime: "2026-03-01T10:00:05.000Z" }),
        span(traceId, "a000000000000002", MINI),
        // Reported: kept even though the table has a (different) price.
        span(traceId, "a000000000000003", { ...MINI, costUsd: 0.5 }),
        // Reported as zero: a cost too.
        span(traceId, "a000000000000004", { ...MINI, costUsd: 0 }),
        // No price: Ollama, an unknown model, a missing token count.
        span(traceId, "a000000000000005", { model: "llama3.1:8b", provider: "ollama", inputTokens: 10, outputTokens: 5 }),
        span(traceId, "a000000000000006", { ...MINI, outputTokens: undefined }),
        // Not an LLM call.
        span(traceId, "a000000000000007", { ...MINI, kind: "tool" }),
      ]);

      const detail = await api.get<TraceJson>(`/v1/traces/${traceId}`);
      const spans = flatten(detail.spans);
      const cost = (spanId: string) => {
        const found = spans.get(spanId);
        return [found?.costUsd, found?.costSource];
      };
      assert.deepEqual(cost("a000000000000002"), [MINI_COST, "estimated"]);
      assert.deepEqual(cost("a000000000000003"), [0.5, "reported"]);
      assert.deepEqual(cost("a000000000000004"), [0, "reported"]);
      for (const spanId of ["a000000000000001", "a000000000000005", "a000000000000006", "a000000000000007"]) {
        assert.deepEqual(cost(spanId), [null, null], spanId);
      }
      // The total counts an estimate, so it is marked as one.
      assert.deepEqual([detail.trace.costUsd, detail.trace.costSource], [0.5000483, "estimated"]);

      const one = await api.get<{ span: { costUsd: number; costSource: string } }>(
        `/v1/traces/${traceId}/spans/a000000000000002`,
      );
      assert.deepEqual([one.span.costUsd, one.span.costSource], [MINI_COST, "estimated"]);
      const { rows } = await pool.query<{ span_id: string; cost_usd: string; cost_source: string }>(
        "SELECT span_id, cost_usd, cost_source FROM spans WHERE trace_id = $1 AND cost_usd IS NOT NULL ORDER BY span_id",
        [traceId],
      );
      assert.deepEqual(
        rows.map((row) => [row.span_id, row.cost_usd, row.cost_source]),
        [
          ["a000000000000002", "0.00004830", "estimated"],
          ["a000000000000003", "0.50000000", "reported"],
          ["a000000000000004", "0.00000000", "reported"],
        ],
      );
    });

    test("a replay's served and blocked calls get no cost; its live calls do, and the diff marks the saving estimated", async () => {
      const api = await startServer({});
      const source = newTraceId();
      const replay = newTraceId();
      await api.postSpans([
        span(source, "a000000000000001", { kind: "agent", endTime: "2026-03-01T10:00:05.000Z", sequence: 0 }),
        span(source, "a000000000000002", { ...MINI, sequence: 1 }),
        span(source, "a000000000000003", { ...MINI, sequence: 2, startTime: "2026-03-01T10:00:02.000Z", endTime: "2026-03-01T10:00:03.000Z" }),
        span(source, "a000000000000004", { ...MINI, sequence: 3, startTime: "2026-03-01T10:00:04.000Z", endTime: "2026-03-01T10:00:04.500Z" }),
      ]);
      // The SDK records served steps with the recording's model and usage.
      const replayed = (spanId: string, mode: string, sourceSpanId: string, fields: Record<string, unknown> = {}) =>
        span(replay, spanId, {
          ...MINI,
          ...fields,
          attributes: { "agenttrace.replay.mode": mode, "agenttrace.replay.source_span_id": sourceSpanId },
        });
      await api.postSpans([
        span(replay, "a000000000000001", {
          kind: "agent",
          endTime: "2026-03-01T10:00:05.000Z",
          attributes: {
            "agenttrace.replay.source_trace_id": source,
            "agenttrace.replay.from_span_id": "a000000000000003",
            "agenttrace.replay.source_span_id": "a000000000000001",
          },
        }),
        replayed("a000000000000002", "cached", "a000000000000002"),
        replayed("a000000000000003", "live", "a000000000000003", {
          startTime: "2026-03-01T10:00:02.000Z",
          endTime: "2026-03-01T10:00:03.000Z",
        }),
        replayed("a000000000000004", "blocked", "a000000000000004", {
          startTime: "2026-03-01T10:00:04.000Z",
          endTime: "2026-03-01T10:00:04.500Z",
        }),
      ]);

      const detail = await api.get<TraceJson>(`/v1/traces/${replay}`);
      const spans = flatten(detail.spans);
      assert.deepEqual([spans.get("a000000000000002")?.costUsd, spans.get("a000000000000002")?.costSource], [null, null]);
      assert.deepEqual([spans.get("a000000000000003")?.costUsd, spans.get("a000000000000003")?.costSource], [MINI_COST, "estimated"]);
      assert.deepEqual([spans.get("a000000000000004")?.costUsd, spans.get("a000000000000004")?.costSource], [null, null]);
      assert.deepEqual([detail.trace.costUsd, detail.trace.costSource], [MINI_COST, "estimated"]);

      // Saved: the served chat, at the cost estimated for it in the recording.
      const diff = await api.get<{ summary: { saved: { inputTokens: number; costUsd: number; costSource: string } } }>(
        `/v1/diff?base=${source}&head=${replay}`,
      );
      assert.deepEqual(
        [diff.summary.saved.inputTokens, diff.summary.saved.costUsd, diff.summary.saved.costSource],
        [166, MINI_COST, "estimated"],
      );
    });

    test("OTLP: a GenAI chat span is estimated from its usage and cache attributes; a served one is not", async () => {
      const api = await startServer({});
      const traceId = newTraceId();
      const attribute = (key: string, value: Record<string, unknown>) => ({ key, value });
      const chat = (spanId: string, attributes: Array<Record<string, unknown>>) => ({
        traceId,
        spanId,
        name: `chat ${spanId}`,
        kind: 3,
        startTimeUnixNano: "1772359200000000000",
        endTimeUnixNano: "1772359201000000000",
        attributes: [attribute("gen_ai.operation.name", { stringValue: "chat" }), ...attributes],
        status: {},
      });
      await api.postOtlp({
        resourceSpans: [
          {
            resource: { attributes: [attribute("service.name", { stringValue: "costs" })] },
            scopeSpans: [
              {
                scope: { name: "test" },
                spans: [
                  chat("b000000000000001", [
                    attribute("gen_ai.provider.name", { stringValue: "openai" }),
                    attribute("gen_ai.request.model", { stringValue: "gpt-4o-mini" }),
                    attribute("gen_ai.usage.input_tokens", { intValue: "120" }),
                    attribute("gen_ai.usage.output_tokens", { intValue: "30" }),
                  ]),
                  // OTLP JSON sends integers as strings; the cache parts are priced.
                  chat("b000000000000002", [
                    attribute("gen_ai.provider.name", { stringValue: "anthropic" }),
                    attribute("gen_ai.request.model", { stringValue: "claude-sonnet-4-6" }),
                    attribute("gen_ai.usage.input_tokens", { intValue: "1000" }),
                    attribute("gen_ai.usage.output_tokens", { intValue: "100" }),
                    attribute("gen_ai.usage.cache_read.input_tokens", { intValue: "600" }),
                    attribute("gen_ai.usage.cache_creation.input_tokens", { intValue: "200" }),
                  ]),
                  chat("b000000000000003", [
                    attribute("gen_ai.provider.name", { stringValue: "openai" }),
                    attribute("gen_ai.request.model", { stringValue: "gpt-4o-mini" }),
                    attribute("gen_ai.usage.input_tokens", { intValue: "120" }),
                    attribute("gen_ai.usage.output_tokens", { intValue: "30" }),
                    attribute("agenttrace.replay.mode", { stringValue: "cached" }),
                  ]),
                ],
              },
            ],
          },
        ],
      });

      const spans = flatten((await api.get<TraceJson>(`/v1/traces/${traceId}`)).spans);
      // 120 × $0.15 + 30 × $0.60.
      assert.deepEqual([spans.get("b000000000000001")?.costUsd, spans.get("b000000000000001")?.costSource], [0.000036, "estimated"]);
      // 200 × $3 + 600 × $0.30 + 200 × $6 (1-hour write) + 100 × $15.
      assert.deepEqual([spans.get("b000000000000002")?.costUsd, spans.get("b000000000000002")?.costSource], [0.00348, "estimated"]);
      assert.deepEqual([spans.get("b000000000000003")?.costUsd, spans.get("b000000000000003")?.costSource], [null, null]);
    });

    test("AGENTTRACE_ESTIMATE_COSTS=false: nothing is estimated, on either path; reported costs still are stored", async () => {
      const api = await startServer({ AGENTTRACE_ESTIMATE_COSTS: "false" });
      const traceId = newTraceId();
      await api.postSpans([
        span(traceId, "a000000000000001", { ...MINI, kind: "agent" }),
        span(traceId, "a000000000000002", MINI),
        span(traceId, "a000000000000003", { ...MINI, costUsd: 0.25 }),
      ]);
      const detail = await api.get<TraceJson>(`/v1/traces/${traceId}`);
      const spans = flatten(detail.spans);
      assert.deepEqual([spans.get("a000000000000002")?.costUsd, spans.get("a000000000000002")?.costSource], [null, null]);
      assert.deepEqual([detail.trace.costUsd, detail.trace.costSource], [0.25, "reported"]);

      const otlpTrace = newTraceId();
      await api.postOtlp({
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: otlpTrace,
                    spanId: "b000000000000001",
                    name: "chat gpt-4o-mini",
                    startTimeUnixNano: "1772359200000000000",
                    endTimeUnixNano: "1772359201000000000",
                    attributes: [
                      { key: "gen_ai.operation.name", value: { stringValue: "chat" } },
                      { key: "gen_ai.provider.name", value: { stringValue: "openai" } },
                      { key: "gen_ai.request.model", value: { stringValue: "gpt-4o-mini" } },
                      { key: "gen_ai.usage.input_tokens", value: { intValue: "120" } },
                      { key: "gen_ai.usage.output_tokens", value: { intValue: "30" } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      });
      const otlp = await api.get<TraceJson>(`/v1/traces/${otlpTrace}`);
      assert.deepEqual([otlp.trace.costUsd, otlp.trace.costSource], [null, null]);

      assert.deepEqual(await api.get("/v1/pricing"), {
        estimating: false,
        tableDate: loadPricing({}).info.tableDate,
        overridesTableDate: null,
      });
    });

    test("AGENTTRACE_PRICES_FILE: its prices win over the list prices, and it can price other providers", async () => {
      const file = path.join(tempDir, "prices.json");
      fs.writeFileSync(
        file,
        JSON.stringify({
          tableDate: "2027-01-05",
          models: [
            { provider: "openai", model: "gpt-4o-mini", input: 1, output: 2 },
            { provider: "ollama", model: "llama3.1:8b", input: 0, output: 0 },
          ],
        }),
      );
      const api = await startServer({ AGENTTRACE_PRICES_FILE: file });
      const traceId = newTraceId();
      await api.postSpans([
        span(traceId, "a000000000000001", { kind: "agent" }),
        span(traceId, "a000000000000002", { ...MINI, model: "gpt-4o-mini-2024-07-18" }),
        span(traceId, "a000000000000003", { model: "llama3.1:8b", provider: "ollama", inputTokens: 10, outputTokens: 5 }),
        span(traceId, "a000000000000004", { ...MINI, model: "gpt-4o" }),
      ]);
      const spans = flatten((await api.get<TraceJson>(`/v1/traces/${traceId}`)).spans);
      // 166 × $1 + 39 × $2, per million.
      assert.deepEqual([spans.get("a000000000000002")?.costUsd, spans.get("a000000000000002")?.costSource], [0.000244, "estimated"]);
      assert.deepEqual([spans.get("a000000000000003")?.costUsd, spans.get("a000000000000003")?.costSource], [0, "estimated"]);
      // Not in the file: the list price. 166 × $2.50 + 39 × $10.
      assert.equal(spans.get("a000000000000004")?.costUsd, 0.000805);

      assert.deepEqual(await api.get("/v1/pricing"), {
        estimating: true,
        tableDate: loadPricing({}).info.tableDate,
        overridesTableDate: "2027-01-05",
      });
    });

    test("rows stored before migration 007 have no source; a cost among them reads as reported", async () => {
      const api = await startServer({});
      const traceId = newTraceId();
      await api.postSpans([span(traceId, "a000000000000001", { ...MINI, kind: "agent", costUsd: 0.125 })]);
      await pool.query("UPDATE spans SET cost_source = NULL WHERE trace_id = $1", [traceId]);
      await pool.query("UPDATE traces SET cost_source = NULL WHERE trace_id = $1", [traceId]);

      let detail = await api.get<TraceJson>(`/v1/traces/${traceId}`);
      assert.deepEqual([detail.trace.costUsd, detail.trace.costSource], [0.125, "reported"]);
      assert.equal(flatten(detail.spans).get("a000000000000001")?.costSource, "reported");

      // A span arriving later recomputes the summary: still reported.
      await api.postSpans([span(traceId, "a000000000000002", { kind: "tool" })]);
      detail = await api.get<TraceJson>(`/v1/traces/${traceId}`);
      assert.deepEqual([detail.trace.costUsd, detail.trace.costSource], [0.125, "reported"]);

      // And the schema keeps a source from standing without a cost.
      await assert.rejects(
        pool.query("UPDATE spans SET cost_source = 'estimated', cost_usd = NULL WHERE trace_id = $1", [traceId]),
        /spans_cost_source_cost_chk/,
      );
      await assert.rejects(
        pool.query("UPDATE spans SET cost_source = 'guessed' WHERE trace_id = $1", [traceId]),
        /spans_cost_source_chk/,
      );
    });
  },
);
