import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { after, before, describe, test } from "node:test";

import { Pool } from "pg";

import { MIGRATIONS_DIR, runMigrations } from "../src/config/migrate";
import { generateApiKey } from "../src/modules/auth/api-keys";
import { createApiKeysRepository, type ApiKeysRepository } from "../src/modules/auth/api-keys.repo";
import { validateSpanBatch } from "../src/modules/tracing/span-validation";
import { decodeCursor, traceFilterKey } from "../src/modules/tracing/cursor";
import {
  buildListTracesQuery,
  createTracingRepository,
  lockTraces,
  TRACE_LOCK_NAMESPACE,
  type TracingRepository,
} from "../src/modules/tracing/tracing.repo";
import {
  getDiff,
  getSpan,
  getTraceDetail,
  getTraceOutline,
  listTraces,
} from "../src/modules/tracing/tracing.service";
import {
  NO_TRACE_FILTER,
  type IngestSpan,
  type ProjectId,
  type TraceCursor,
  type TraceId,
  type TracePage,
} from "../src/modules/tracing/types";

/**
 * Runs against a real PostgreSQL only when TEST_DATABASE_URL is set, and
 * applies the migrations there first. Every test works in a project of its
 * own, so the suite can run repeatedly against the same database.
 */
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || undefined;
const SKIP_REASON =
  "TEST_DATABASE_URL is not set: skipping the PostgreSQL integration tests " +
  "(set it to a disposable database to run them)";

function newTraceId(): TraceId {
  return randomBytes(16).toString("hex");
}

function newSpanId(): string {
  return randomBytes(8).toString("hex");
}

/** Spans as the API stores them: through the real validator. */
function validated(rawSpans: Array<Record<string, unknown>>): IngestSpan[] {
  const result = validateSpanBatch({ spans: rawSpans });
  if (!result.ok) {
    throw new Error(`Fixture spans are invalid: ${JSON.stringify(result.issues)}`);
  }
  return result.spans;
}

interface TraceRow {
  name: string | null;
  root_span_id: string | null;
  status: string;
  started_at: string;
  ended_at: string;
  span_count: number;
  error_count: number;
  input_tokens: string | null;
  output_tokens: string | null;
  cost_usd: string | null;
}

describe("tracing on PostgreSQL", { skip: TEST_DATABASE_URL === undefined ? SKIP_REASON : false }, () => {
  let pool: Pool;
  let tracing: TracingRepository;
  let apiKeys: ApiKeysRepository;

  before(async () => {
    await runMigrations(TEST_DATABASE_URL);
    pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 12 });
    tracing = createTracingRepository(pool);
    apiKeys = createApiKeysRepository(pool);
  });

  after(async () => {
    await pool?.end();
  });

  test("the legacy run tables are gone after migrating", async () => {
    const result = await pool.query<{ runs: string | null; node_results: string | null }>(
      "SELECT to_regclass('public.runs')::text AS runs, to_regclass('public.node_results')::text AS node_results",
    );
    assert.deepEqual(result.rows[0], { runs: null, node_results: null });
  });

  async function newProject(): Promise<ProjectId> {
    const { keyHash, keyPrefix } = generateApiKey();
    const created = await apiKeys.createApiKey(`integration-${randomUUID()}`, {
      keyHash,
      keyPrefix,
    });
    return created.projectId;
  }

  async function readTrace(projectId: ProjectId, traceId: TraceId): Promise<TraceRow | null> {
    const result = await pool.query<TraceRow>(
      `SELECT name, root_span_id, status,
              to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS started_at,
              to_char(ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ended_at,
              span_count, error_count, input_tokens::text, output_tokens::text, cost_usd::text
         FROM traces WHERE project_id = $1 AND trace_id = $2`,
      [projectId, traceId],
    );
    return result.rows[0] ?? null;
  }

  async function countSpans(projectId: ProjectId, traceId: TraceId): Promise<number> {
    const result = await pool.query<{ count: string }>(
      `SELECT count(*) FROM spans WHERE project_id = $1 AND trace_id = $2`,
      [projectId, traceId],
    );
    return Number(result.rows[0]?.count);
  }

  /** agent → (llm, tool): a 3-span trace whose tool call failed. */
  function reincarn8(traceId: TraceId): Array<Record<string, unknown>> {
    return [
      {
        traceId,
        spanId: "a000000000000001",
        name: "answer-question",
        kind: "agent",
        status: "ok",
        startTime: "2026-03-01T10:00:00.000Z",
        endTime: "2026-03-01T10:00:05.000Z",
      },
      {
        traceId,
        spanId: "a000000000000002",
        parentSpanId: "a000000000000001",
        name: "llm.chat",
        kind: "llm",
        status: "ok",
        startTime: "2026-03-01T10:00:00.250Z",
        endTime: "2026-03-01T10:00:02.000Z",
        inputTokens: 1200,
        outputTokens: 80,
        costUsd: 0.0123,
      },
      {
        traceId,
        spanId: "a000000000000003",
        parentSpanId: "a000000000000001",
        name: "search",
        kind: "tool",
        status: "error",
        startTime: "2026-03-01T10:00:02.000Z",
        endTime: "2026-03-01T10:00:06.500Z",
        error: { type: "HTTPError", message: "503" },
        inputTokens: 5,
        costUsd: 0.0000001,
      },
    ];
  }

  const EXPECTED_SUMMARY: TraceRow = {
    name: "answer-question",
    root_span_id: "a000000000000001",
    // The root span is ok, so the trace is, despite the failed tool call.
    status: "ok",
    started_at: "2026-03-01T10:00:00.000Z",
    // The failing tool outlived the root span; the trace ends with it.
    ended_at: "2026-03-01T10:00:06.500Z",
    span_count: 3,
    error_count: 1,
    input_tokens: "1205",
    output_tokens: "80",
    cost_usd: "0.01230010",
  };

  test("re-ingesting a batch stores no duplicates and leaves the summary unchanged", async () => {
    const projectId = await newProject();
    const traceId = newTraceId();
    const spans = validated(reincarn8(traceId));

    const updatedAt = async () =>
      (
        await pool.query<{ updated_at: Date }>(
          `SELECT updated_at FROM traces WHERE project_id = $1 AND trace_id = $2`,
          [projectId, traceId],
        )
      ).rows[0]?.updated_at.getTime();

    assert.deepEqual(await tracing.ingestSpans(projectId, spans), { accepted: 3, duplicates: 0 });
    const firstUpdatedAt = await updatedAt();
    assert.deepEqual(await tracing.ingestSpans(projectId, spans), { accepted: 0, duplicates: 3 });
    // A pure retry does not touch the summary at all.
    assert.equal(await updatedAt(), firstUpdatedAt);
    assert.deepEqual(await tracing.ingestSpans(projectId, spans.slice(1)), {
      accepted: 0,
      duplicates: 2,
    });

    assert.equal(await countSpans(projectId, traceId), 3);
    assert.deepEqual(await readTrace(projectId, traceId), EXPECTED_SUMMARY);
  });

  test("a retried span keeps its first-written content", async () => {
    const projectId = await newProject();
    const traceId = newTraceId();
    const [root] = reincarn8(traceId);

    await tracing.ingestSpans(projectId, validated([{ ...root, name: "first" }]));
    await tracing.ingestSpans(projectId, validated([{ ...root, name: "second" }]));

    assert.equal((await readTrace(projectId, traceId))?.name, "first");
  });

  test("out-of-order batches give the same summary as in-order ones", async () => {
    const projectId = await newProject();
    const traceId = newTraceId();
    const [root, llm, tool] = reincarn8(traceId);

    // Children first: the trace exists, but has no root (so no name) yet,
    // and with no root to take the status from, the failed span decides it.
    await tracing.ingestSpans(projectId, validated([tool]));
    const beforeRoot = await readTrace(projectId, traceId);
    assert.equal(beforeRoot?.name, null);
    assert.equal(beforeRoot?.root_span_id, null);
    assert.equal(beforeRoot?.status, "error");
    assert.equal(beforeRoot?.span_count, 1);

    // The root arrives ok, and the trace flips to ok.
    await tracing.ingestSpans(projectId, validated([root]));
    await tracing.ingestSpans(projectId, validated([llm]));

    assert.deepEqual(await readTrace(projectId, traceId), EXPECTED_SUMMARY);
  });

  test("trace status is the root span's, the earliest root's when there are several", async () => {
    const projectId = await newProject();
    const failed = { status: "error", error: { message: "boom" } };

    async function statusOf(spans: Array<Record<string, unknown>>) {
      const traceId = newTraceId();
      await tracing.ingestSpans(
        projectId,
        validated(spans.map((candidate) => ({ ...candidate, traceId }))),
      );
      const summary = await readTrace(projectId, traceId);
      return {
        status: summary?.status,
        root_span_id: summary?.root_span_id,
        error_count: summary?.error_count,
      };
    }

    const [root, llm] = reincarn8(newTraceId());
    // Same start as the root but a higher span id: still not the root.
    const tiedRoot = { ...root, spanId: "a0000000000000ff" };
    // A lower span id but a later start: start time decides first.
    const laterRoot = {
      ...root,
      spanId: "a000000000000000",
      startTime: "2026-03-01T10:00:01.000Z",
    };

    assert.deepEqual(await statusOf([{ ...root, ...failed }, llm]), {
      status: "error",
      root_span_id: "a000000000000001",
      error_count: 1,
    });
    assert.deepEqual(await statusOf([root, { ...llm, ...failed }]), {
      status: "ok",
      root_span_id: "a000000000000001",
      error_count: 1,
    });
    assert.deepEqual(await statusOf([root, { ...laterRoot, ...failed }]), {
      status: "ok",
      root_span_id: "a000000000000001",
      error_count: 1,
    });
    assert.deepEqual(await statusOf([{ ...root, ...failed }, tiedRoot, laterRoot]), {
      status: "error",
      root_span_id: "a000000000000001",
      error_count: 1,
    });
    assert.deepEqual(await statusOf([{ ...llm, ...failed }]), {
      status: "error",
      root_span_id: null,
      error_count: 1,
    });
    assert.deepEqual(await statusOf([llm]), { status: "ok", root_span_id: null, error_count: 0 });
  });

  test("trace locks are taken in lock-key order, not trace-id order", async () => {
    const projectId = await newProject();

    async function lockKey(traceId: TraceId): Promise<number> {
      const result = await pool.query<{ key: number }>(
        `SELECT hashtext($1::text || '/' || $2) AS key`,
        [projectId, traceId],
      );
      return Number(result.rows[0]?.key);
    }

    // Two traces whose ids sort the opposite way round from their lock
    // keys, so locking in id order and in key order differ.
    let firstId: TraceId;
    let secondId: TraceId;
    for (;;) {
      [firstId, secondId] = [newTraceId(), newTraceId()].sort() as [TraceId, TraceId];
      if ((await lockKey(firstId)) > (await lockKey(secondId))) {
        break;
      }
    }
    const highKeyTrace = firstId;
    const lowKeyTrace = secondId;

    // pg_locks shows the int4 key as an unsigned oid.
    const highKey = await lockKey(highKeyTrace);
    const highOid = highKey < 0 ? highKey + 2 ** 32 : highKey;
    const label = (lock: { key: string }) => (Number(lock.key) === highOid ? "high" : "low");

    /**
     * Holds one trace's lock in another transaction, lets lockTraces block
     * on it, and reports which of the two keys it had taken by then and
     * which it was waiting for.
     */
    async function lockWhileHeld(heldTrace: TraceId) {
      const holder = await pool.connect();
      const locker = await pool.connect();
      try {
        await holder.query("BEGIN");
        await lockTraces(holder, projectId, [heldTrace]);
        const pidResult = await locker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        await locker.query("BEGIN");
        // Ids in sorted order, as ingestSpans would pass them.
        const locking = lockTraces(locker, projectId, [firstId, secondId]);
        locking.catch(() => {});

        const deadline = Date.now() + 5_000;
        for (;;) {
          const locks = await pool.query<{ key: string; granted: boolean }>(
            `SELECT objid::bigint AS key, granted FROM pg_locks
              WHERE locktype = 'advisory' AND pid = $1 AND classid = $2 AND objsubid = 2`,
            [pidResult.rows[0]?.pid, TRACE_LOCK_NAMESPACE],
          );
          const taken = locks.rows.filter((lock) => lock.granted).map(label);
          const waitingFor = locks.rows.filter((lock) => !lock.granted).map(label);
          if (waitingFor.length > 0) {
            await holder.query("ROLLBACK");
            await locking;
            await locker.query("ROLLBACK");
            return { taken, waitingFor };
          }
          assert.ok(Date.now() < deadline, "lockTraces never blocked");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      } finally {
        // Destroying the connections ends their sessions, which releases
        // any lock a failed assertion left behind.
        holder.release(true);
        locker.release(true);
      }
    }

    // The low key comes first, although its trace id sorts second.
    assert.deepEqual(await lockWhileHeld(highKeyTrace), { taken: ["low"], waitingFor: ["high"] });
    assert.deepEqual(await lockWhileHeld(lowKeyTrace), { taken: [], waitingFor: ["low"] });
  });

  test("concurrent batches for one trace are all counted", async () => {
    const projectId = await newProject();
    const traceId = newTraceId();
    const batches = Array.from({ length: 10 }, (_, batchIndex) =>
      validated(
        Array.from({ length: 20 }, (_, spanIndex) => ({
          traceId,
          spanId: newSpanId(),
          parentSpanId: "f000000000000001",
          name: `step-${batchIndex}-${spanIndex}`,
          kind: "function",
          status: "ok",
          startTime: `2026-03-01T10:00:${String(batchIndex).padStart(2, "0")}.000Z`,
          endTime: `2026-03-01T10:01:${String(spanIndex).padStart(2, "0")}.000Z`,
          inputTokens: 1,
        })),
      ),
    );

    const results = await Promise.all(
      batches.map((batch) => tracing.ingestSpans(projectId, batch)),
    );

    assert.equal(
      results.reduce((sum, result) => sum + result.accepted, 0),
      200,
    );
    const summary = await readTrace(projectId, traceId);
    assert.equal(summary?.span_count, 200);
    assert.equal(summary?.input_tokens, "200");
    assert.equal(summary?.started_at, "2026-03-01T10:00:00.000Z");
    assert.equal(summary?.ended_at, "2026-03-01T10:01:19.000Z");
  });

  test("JSON null and SQL NULL survive the round trip as different values", async () => {
    const projectId = await newProject();
    const traceId = newTraceId();
    const [root, llm, tool] = reincarn8(traceId);

    await tracing.ingestSpans(
      projectId,
      validated([
        { ...root, input: null, output: { answer: null, items: [null] } },
        { ...llm, input: "prompt" },
        tool,
      ]),
    );

    const rows = await pool.query<{
      span_id: string;
      input_is_sql_null: boolean;
      input: string | null;
      output_is_sql_null: boolean;
      output: string | null;
      error: string | null;
      attributes: string;
    }>(
      `SELECT span_id, input IS NULL AS input_is_sql_null, input::text,
              output IS NULL AS output_is_sql_null, output::text,
              error::text, attributes::text
         FROM spans WHERE project_id = $1 AND trace_id = $2 ORDER BY span_id`,
      [projectId, traceId],
    );

    assert.deepEqual(rows.rows, [
      {
        span_id: "a000000000000001",
        input_is_sql_null: false,
        input: "null",
        output_is_sql_null: false,
        // Stored as sent (JSON, not JSONB: see migration 006).
        output: '{"answer":null,"items":[null]}',
        error: null,
        attributes: "{}",
      },
      {
        span_id: "a000000000000002",
        input_is_sql_null: false,
        input: '"prompt"',
        output_is_sql_null: true,
        output: null,
        error: null,
        attributes: "{}",
      },
      {
        span_id: "a000000000000003",
        input_is_sql_null: true,
        input: null,
        output_is_sql_null: true,
        output: null,
        error: '{"type": "HTTPError", "message": "503"}',
        attributes: "{}",
      },
    ]);
  });

  test("payloads come back with their keys in the order they were sent, not JSONB's", async () => {
    const projectId = await newProject();
    const traceId = newTraceId();
    const [root, llm, tool] = reincarn8(traceId);
    // Keys not in JSONB's order (shorter keys first), at every level.
    const input = { question: "umbrella?", q: 1, nested: [{ zeta: 1, b: 2 }] };
    const output = { temperatureC: 14, city: "Oslo", conditions: "light rain", "10": "ten", "2": "two" };

    await tracing.ingestSpans(projectId, validated([{ ...root, input, output }, llm, tool]));

    const rootSpanId = "a000000000000001";
    const span = await tracing.getSpan(projectId, traceId, rootSpanId);
    const stored = await tracing.getTrace(projectId, traceId);
    for (const read of [span, stored?.spans.find((each) => each.spanId === rootSpanId)]) {
      assert.equal(JSON.stringify(read?.input), JSON.stringify(input));
      assert.equal(JSON.stringify(read?.output), JSON.stringify(output));
    }
  });

  test("the same ids in two projects are separate spans and traces", async () => {
    const projectA = await newProject();
    const projectB = await newProject();
    const traceId = newTraceId();
    const spans = validated(reincarn8(traceId));

    assert.deepEqual(await tracing.ingestSpans(projectA, spans), { accepted: 3, duplicates: 0 });
    assert.deepEqual(await tracing.ingestSpans(projectB, spans.slice(0, 1)), {
      accepted: 1,
      duplicates: 0,
    });

    assert.equal((await readTrace(projectA, traceId))?.span_count, 3);
    assert.equal((await readTrace(projectB, traceId))?.span_count, 1);
    assert.equal((await readTrace(projectB, traceId))?.status, "ok");
  });

  test("a batch the database rejects stores nothing, not even its valid spans", async () => {
    const projectId = await newProject();
    const traceId = newTraceId();
    const [root, llm] = validated(reincarn8(traceId));
    // Bypasses the validator to hit spans_time_order_chk.
    const broken: IngestSpan = { ...llm, endTime: "2026-03-01T09:00:00.000Z" };

    await assert.rejects(() => tracing.ingestSpans(projectId, [root, broken]), /spans_time_order_chk/);

    assert.equal(await countSpans(projectId, traceId), 0);
    assert.equal(await readTrace(projectId, traceId), null);
    // The pool is still usable after the rollback.
    assert.deepEqual(await tracing.ingestSpans(projectId, [root]), { accepted: 1, duplicates: 0 });
  });

  test("a full 1000-span batch with large payloads stays within one statement", async () => {
    const projectId = await newProject();
    const traceId = newTraceId();
    const spans = validated(
      Array.from({ length: 1000 }, (_, index) => ({
        traceId,
        spanId: (index + 1).toString(16).padStart(16, "0"),
        name: `step-${index}`,
        kind: "function",
        status: "ok",
        startTime: "2026-03-01T10:00:00.000Z",
        endTime: "2026-03-01T10:00:01.000Z",
        input: { text: "x".repeat(2000) },
      })),
    );

    assert.deepEqual(await tracing.ingestSpans(projectId, spans), {
      accepted: 1000,
      duplicates: 0,
    });
    assert.equal((await readTrace(projectId, traceId))?.span_count, 1000);
  });

  test("API keys: lookup by hash, project reuse by name, and revocation", async () => {
    const projectName = `integration-${randomUUID()}`;
    const first = generateApiKey();
    const second = generateApiKey();

    const created = await apiKeys.createApiKey(projectName, first);
    const reused = await apiKeys.createApiKey(projectName, second);

    assert.equal(created.projectCreated, true);
    assert.equal(reused.projectCreated, false);
    assert.equal(reused.projectId, created.projectId);
    assert.equal(await apiKeys.findProjectIdByKeyHash(first.keyHash), created.projectId);
    assert.equal(await apiKeys.findProjectIdByKeyHash(second.keyHash), created.projectId);
    assert.equal(await apiKeys.findProjectIdByKeyHash(generateApiKey().keyHash), null);

    await pool.query(`UPDATE api_keys SET revoked_at = now() WHERE key_hash = $1`, [
      first.keyHash,
    ]);

    assert.equal(await apiKeys.findProjectIdByKeyHash(first.keyHash), null);
    assert.equal(await apiKeys.findProjectIdByKeyHash(second.keyHash), created.projectId);

    const stored = await pool.query<{ key_prefix: string }>(
      `SELECT key_prefix FROM api_keys WHERE project_id = $1 ORDER BY created_at`,
      [created.projectId],
    );
    assert.deepEqual(
      stored.rows.map((row) => row.key_prefix),
      [first.keyPrefix, second.keyPrefix],
    );
  });

  // -------------------------------------------------------------------
  // Query API
  // -------------------------------------------------------------------

  test("getTrace reads back the tree, absent vs null payloads, and numeric types", async () => {
    const projectId = await newProject();
    const traceId = newTraceId();
    const [root, llm, tool] = reincarn8(traceId);
    await tracing.ingestSpans(
      projectId,
      validated([
        { ...root, input: null, output: { answer: null }, attributes: { "gen_ai.system": "x" } },
        { ...llm, input: [{ role: "user", content: "hi" }], model: "m", provider: "p" },
        tool,
      ]),
    );

    const detail = await getTraceDetail(projectId, traceId, { repository: tracing });

    assert.ok(detail !== null);
    assert.deepEqual(detail.trace, {
      traceId,
      name: "answer-question",
      rootSpanId: "a000000000000001",
      status: "ok",
      startTime: "2026-03-01T10:00:00.000Z",
      endTime: "2026-03-01T10:00:06.500Z",
      durationMs: 6500,
      spanCount: 3,
      errorCount: 1,
      inputTokens: 1205,
      outputTokens: 80,
      costUsd: 0.0123001,
      costSource: "reported",
      llmSpanCount: 1,
      unpricedLlmSpanCount: 0,
      unpricedCostNote: null,
      updatedAt: detail.trace.updatedAt,
      replayOf: null,
    });
    assert.match(detail.trace.updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.deepEqual(detail.orphans, []);

    const [rootNode] = detail.spans;
    assert.ok(rootNode !== undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(rootNode, "input"), true);
    assert.equal(rootNode.input, null);
    assert.deepEqual(rootNode.output, { answer: null });
    assert.deepEqual(rootNode.attributes, { "gen_ai.system": "x" });
    assert.equal(rootNode.durationMs, 5000);

    const [llmNode, toolNode] = rootNode.children;
    assert.deepEqual(llmNode?.input, [{ role: "user", content: "hi" }]);
    assert.equal(Object.prototype.hasOwnProperty.call(llmNode, "output"), false);
    assert.equal(llmNode?.costUsd, 0.0123);
    assert.equal(llmNode?.costSource, "reported");
    assert.equal(llmNode?.inputTokens, 1200);
    assert.equal(llmNode?.model, "m");
    assert.equal(Object.prototype.hasOwnProperty.call(toolNode, "input"), false);
    assert.deepEqual(toolNode?.error, { type: "HTTPError", message: "503" });
    assert.equal(toolNode?.costUsd, 0.0000001);
    assert.equal(toolNode?.durationMs, 4500);
  });

  test("sequence is stored, read back, and orders spans that start in the same millisecond", async () => {
    const projectId = await newProject();
    const traceId = newTraceId();
    const sameMs = "2026-03-01T10:00:01.000Z";
    const child = (spanId: string, sequence?: number) => ({
      traceId,
      spanId,
      parentSpanId: "b000000000000001",
      name: spanId,
      kind: "tool",
      status: "ok",
      startTime: sameMs,
      endTime: sameMs,
      ...(sequence === undefined ? {} : { sequence }),
    });
    // Two roots in the same millisecond: sequence picks the summary's root,
    // so it is also the tree's first root.
    const root = (spanId: string, sequence: number) => ({
      traceId,
      spanId,
      name: spanId,
      kind: "agent",
      status: "ok",
      startTime: "2026-03-01T10:00:00.000Z",
      endTime: "2026-03-01T10:00:05.000Z",
      sequence,
    });

    await tracing.ingestSpans(
      projectId,
      validated([
        child("b0000000000000a1", 3),
        root("b0000000000000ff", 1),
        child("b0000000000000a0"),
        child("b0000000000000f2", 2),
        root("b000000000000001", 0),
      ]),
    );

    const stored = await tracing.getTrace(projectId, traceId);
    assert.ok(stored !== null);
    assert.deepEqual(
      stored.spans.map((span) => [span.spanId, span.sequence]),
      [
        ["b000000000000001", 0],
        ["b0000000000000ff", 1],
        ["b0000000000000f2", 2],
        ["b0000000000000a1", 3],
        // No sequence: after every span of its millisecond that has one.
        ["b0000000000000a0", null],
      ],
    );
    assert.equal(stored.trace.rootSpanId, "b000000000000001");

    const detail = await getTraceDetail(projectId, traceId, { repository: tracing });
    assert.equal(detail?.spans[0]?.spanId, "b000000000000001");
    assert.deepEqual(
      detail?.spans[0]?.children.map((node) => node.spanId),
      ["b0000000000000f2", "b0000000000000a1", "b0000000000000a0"],
    );
  });

  test("the database rejects a negative sequence", async () => {
    const projectId = await newProject();
    const [root] = validated(reincarn8(newTraceId()));
    assert.ok(root !== undefined);

    // Bypasses the validator to hit spans_sequence_chk.
    await assert.rejects(
      () => tracing.ingestSpans(projectId, [{ ...root, sequence: -1 }]),
      /spans_sequence_chk/,
    );
  });

  test("getTrace never returns another project's trace", async () => {
    const owner = await newProject();
    const other = await newProject();
    const traceId = newTraceId();
    await tracing.ingestSpans(owner, validated(reincarn8(traceId)));

    assert.equal(await tracing.getTrace(other, traceId), null);
    assert.equal(await getTraceDetail(other, traceId, { repository: tracing }), null);
    assert.notEqual(await tracing.getTrace(owner, traceId), null);
  });

  test("listTraces pages newest first through ties without gaps or repeats", async () => {
    const projectId = await newProject();
    const other = await newProject();
    const at = (second: number) => `2026-04-01T00:00:${String(second).padStart(2, "0")}.000Z`;
    // Three traces share one start instant, so trace_id must break the tie.
    const starts = [10, 20, 20, 20, 30, 5, 40];
    const traceIds = starts.map(() => newTraceId());

    await tracing.ingestSpans(
      projectId,
      validated(
        traceIds.map((traceId, index) => ({
          traceId,
          spanId: "b000000000000001",
          name: `trace-${index}`,
          kind: "agent",
          status: "ok",
          startTime: at(starts[index] ?? 0),
          endTime: at(50),
        })),
      ),
    );
    // Another project's newer trace must not show up.
    await tracing.ingestSpans(other, validated([{ ...reincarn8(newTraceId())[0] }]));

    const expected = traceIds
      .map((traceId, index) => ({ traceId, start: at(starts[index] ?? 0) }))
      .sort((a, b) =>
        a.start === b.start ? b.traceId.localeCompare(a.traceId) : b.start.localeCompare(a.start),
      )
      .map((entry) => entry.traceId);

    const seen: string[] = [];
    let cursor: TraceCursor | null = null;
    let pages = 0;
    do {
      const page: TracePage = await listTraces(
        projectId,
        { limit: 2, after: cursor, filter: NO_TRACE_FILTER },
        { repository: tracing },
      );
      seen.push(...page.traces.map((trace) => trace.traceId));
      cursor = page.nextCursor === null ? null : (decodeCursor(page.nextCursor)?.position ?? null);
      assert.ok(page.nextCursor === null || cursor !== null, "nextCursor must decode");
      pages += 1;
    } while (cursor !== null);

    assert.deepEqual(seen, expected);
    assert.equal(pages, 4);
  });

  test("listTraces filters by status and by name, ignoring case and taking wildcards literally", async () => {
    const projectId = await newProject();
    const at = (second: number) => `2026-05-01T00:00:${String(second).padStart(2, "0")}.000Z`;
    const traces: Array<{ name: string; status: "ok" | "error" }> = [
      { name: "Weather-Agent", status: "ok" },
      { name: "weather report", status: "error" },
      { name: "50% off", status: "ok" },
      { name: "a_b", status: "ok" },
      { name: "axb", status: "ok" },
      { name: "back\\slash", status: "error" },
      { name: "WEATHER again", status: "error" },
    ];
    const ids = traces.map(() => newTraceId());
    await tracing.ingestSpans(
      projectId,
      validated(
        traces.map(({ name, status }, index) => ({
          traceId: ids[index],
          spanId: "c000000000000001",
          name,
          kind: "agent",
          status,
          startTime: at(index + 1),
          endTime: at(index + 1),
          ...(status === "error" ? { error: { message: "failed" } } : {}),
        })),
      ),
    );
    // A trace whose root has not arrived has no name, so a name search skips it.
    await tracing.ingestSpans(
      projectId,
      validated([
        {
          traceId: newTraceId(),
          spanId: "c000000000000002",
          parentSpanId: "c000000000000009",
          name: "weather child",
          kind: "tool",
          status: "ok",
          startTime: at(30),
          endTime: at(30),
        },
      ]),
    );

    const list = async (status: "ok" | "error" | null, nameContains: string | null) => {
      const page = await listTraces(
        projectId,
        { limit: 50, after: null, filter: { status, nameContains } },
        { repository: tracing },
      );
      return page.traces.map((trace) => trace.name);
    };

    assert.deepEqual(await list(null, "weather"), ["WEATHER again", "weather report", "Weather-Agent"]);
    assert.deepEqual(await list("error", "WeAtHeR"), ["WEATHER again", "weather report"]);
    // The nameless trace is ok and newest, so a status filter alone lists it.
    assert.deepEqual(await list("ok", null), [null, "axb", "a_b", "50% off", "Weather-Agent"]);
    assert.deepEqual(await list(null, "%"), ["50% off"]);
    assert.deepEqual(await list(null, "a_b"), ["a_b"]);
    assert.deepEqual(await list(null, "\\"), ["back\\slash"]);
    assert.deepEqual(await list(null, "' OR ''='"), []);
  });

  test("listTraces pages a filtered list through its cursor without gaps or repeats", async () => {
    const projectId = await newProject();
    const at = (second: number) => `2026-05-02T00:00:${String(second).padStart(2, "0")}.000Z`;
    const ids = Array.from({ length: 9 }, () => newTraceId());
    await tracing.ingestSpans(
      projectId,
      validated(
        ids.map((traceId, index) => ({
          traceId,
          spanId: "d000000000000001",
          name: index % 3 === 0 ? "nightly-eval" : "chat",
          kind: "agent",
          status: index % 2 === 0 ? "error" : "ok",
          startTime: at(index),
          endTime: at(index),
          ...(index % 2 === 0 ? { error: { message: "failed" } } : {}),
        })),
      ),
    );
    const filter = { status: "error" as const, nameContains: "EVAL" };
    // Errors named *eval*: indexes 0 and 6, newest first.
    const expected = [ids[6], ids[0]];

    const seen: string[] = [];
    let cursor: TraceCursor | null = null;
    do {
      const page: TracePage = await listTraces(
        projectId,
        { limit: 1, after: cursor, filter },
        { repository: tracing },
      );
      seen.push(...page.traces.map((trace) => trace.traceId));
      const decoded = page.nextCursor === null ? null : decodeCursor(page.nextCursor);
      assert.ok(decoded === null || decoded.filterKey === traceFilterKey(filter));
      cursor = decoded?.position ?? null;
    } while (cursor !== null);

    assert.deepEqual(seen, expected);
  });

  test("getTraceOutline leaves payloads out and reports what was there", async () => {
    const projectId = await newProject();
    const traceId = newTraceId();
    const [root, llm, tool] = reincarn8(traceId);
    const bigPrompt = "x".repeat(10_000);
    await tracing.ingestSpans(
      projectId,
      validated([
        { ...root, input: null, attributes: { "gen_ai.system": "x" } },
        { ...llm, input: [{ role: "user", content: bigPrompt }], output: "ok" },
        tool,
      ]),
    );

    const outline = await getTraceOutline(projectId, traceId, { repository: tracing });
    const detail = await getTraceDetail(projectId, traceId, { repository: tracing });

    assert.ok(outline !== null && detail !== null);
    assert.deepEqual(outline.trace, detail.trace);
    assert.deepEqual(outline.orphans, []);
    const [rootNode] = outline.spans;
    assert.ok(rootNode !== undefined);
    const [llmNode, toolNode] = rootNode.children;
    assert.ok(llmNode !== undefined && toolNode !== undefined);

    for (const node of [rootNode, llmNode, toolNode]) {
      for (const field of ["input", "output", "attributes"]) {
        assert.equal(Object.prototype.hasOwnProperty.call(node, field), false, field);
      }
    }
    assert.deepEqual([rootNode.hasInput, rootNode.hasOutput], [true, false]);
    assert.deepEqual([llmNode.hasInput, llmNode.hasOutput], [true, true]);
    assert.deepEqual([toolNode.hasInput, toolNode.hasOutput], [false, false]);
    // JSONB's text form spaces things differently, so sizes are bounds.
    assert.ok(llmNode.payloadBytes >= bigPrompt.length, String(llmNode.payloadBytes));
    assert.ok(llmNode.payloadBytes < bigPrompt.length + 200, String(llmNode.payloadBytes));
    assert.ok(rootNode.payloadBytes > 0 && rootNode.payloadBytes < 100, String(rootNode.payloadBytes));
    assert.deepEqual(toolNode.error, { type: "HTTPError", message: "503" });
    assert.equal(llmNode.inputTokens, 1200);
    assert.equal(llmNode.costUsd, 0.0123);
    assert.equal(toolNode.durationMs, 4500);
    assert.equal(await getTraceOutline(await newProject(), traceId, { repository: tracing }), null);
  });

  test("getSpan reads one span by id, only within its trace and project", async () => {
    const projectId = await newProject();
    const other = await newProject();
    const traceId = newTraceId();
    const [root, llm] = reincarn8(traceId);
    await tracing.ingestSpans(
      projectId,
      validated([root, { ...llm, input: { messages: [] }, output: null, attributes: { a: 1 } }]),
    );

    const span = await getSpan(projectId, traceId, "a000000000000002", { repository: tracing });

    assert.ok(span !== null);
    assert.deepEqual(span.input, { messages: [] });
    assert.equal(Object.prototype.hasOwnProperty.call(span, "output"), true);
    assert.equal(span.output, null);
    assert.deepEqual(span.attributes, { a: 1 });
    assert.equal(span.parentSpanId, "a000000000000001");
    assert.equal(span.durationMs, 1750);
    assert.equal(await getSpan(other, traceId, "a000000000000002", { repository: tracing }), null);
    assert.equal(
      await getSpan(projectId, newTraceId(), "a000000000000002", { repository: tracing }),
      null,
    );
    assert.equal(await getSpan(projectId, traceId, "a000000000000009", { repository: tracing }), null);
  });

  /**
   * The plan of a query when sequential scans and sorts are both priced out:
   * the planner then walks an index whenever one gives the ORDER BY, so the
   * plan shows whether an index can serve the query, whatever the table's size
   * and statistics. Priced on cost alone, a small table can tip it the other
   * way: while traces_pkey is one btree level shallower than
   * traces_project_started_idx (about 110 to 120 rows), traces_pkey plus a
   * sort costs less. This database keeps its rows between runs, so a run
   * could land there.
   */
  async function indexOrderPlan(text: string, values: unknown[]): Promise<string> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      await client.query("SET LOCAL enable_sort = off");
      const plan = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN ${text}`, values);
      return plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }

  const KEYSET_AFTER = ["2026-01-01T00:00:00.000Z", "f".repeat(32)] as const;

  test("a filtered list query still walks the index in order, with no sort step", async () => {
    const projectId = await newProject();
    const { text, values } = buildListTracesQuery(projectId, {
      limit: 21,
      after: { startTime: KEYSET_AFTER[0], traceId: KEYSET_AFTER[1] },
      filter: { status: "error", nameContains: "weather" },
    });
    const plan = await indexOrderPlan(text, values);

    assert.match(plan, /Index (Only )?Scan using traces_project_started_idx/);
    assert.doesNotMatch(plan, /Sort/);
  });

  test("the keyset list query is served in index order, with no sort step", async () => {
    const projectId = await newProject();
    const plan = await indexOrderPlan(
      `SELECT trace_id FROM traces
        WHERE project_id = $1 AND (started_at, trace_id) < ($2::timestamptz, $3::text)
        ORDER BY started_at DESC, trace_id DESC LIMIT 21`,
      [projectId, ...KEYSET_AFTER],
    );

    assert.match(plan, /Index (Only )?Scan using traces_project_started_idx/);
    assert.doesNotMatch(plan, /Sort/);
  });

  test("an order no index gives still has a sort step, so the two tests above can fail", async () => {
    const projectId = await newProject();
    const plan = await indexOrderPlan(
      `SELECT trace_id FROM traces
        WHERE project_id = $1 AND (started_at, trace_id) < ($2::timestamptz, $3::text)
        ORDER BY started_at DESC, trace_id ASC LIMIT 21`,
      [projectId, ...KEYSET_AFTER],
    );

    assert.match(plan, /Sort/);
  });

  test("the plan helper's planner settings end with its transaction, on every pooled connection", async () => {
    await indexOrderPlan("SELECT 1", []);

    const show = async (query: (text: string) => Promise<{ rows: Array<Record<string, string>> }>) => ({
      enable_sort: (await query("SHOW enable_sort")).rows[0]?.enable_sort,
      enable_seqscan: (await query("SHOW enable_seqscan")).rows[0]?.enable_seqscan,
    });
    const defaults = { enable_sort: "on", enable_seqscan: "on" };

    // A plain pooled query, as the next test would make.
    assert.deepEqual(await show((text) => pool.query(text)), defaults);

    // Every idle connection, among them the one the helper released.
    const clients = await Promise.all(Array.from({ length: pool.idleCount }, () => pool.connect()));
    try {
      assert.ok(clients.length > 0);
      for (const client of clients) {
        assert.deepEqual(await show((text) => client.query(text)), defaults);
      }
    } finally {
      for (const client of clients) client.release();
    }
  });

  // -------------------------------------------------------------------
  // Replay lineage, the replayOf filter and the diff
  // -------------------------------------------------------------------

  interface LineageRow {
    source_trace_id: string | null;
    replayed_from_span_id: string | null;
  }

  async function readLineage(projectId: ProjectId, traceId: TraceId): Promise<LineageRow | undefined> {
    const result = await pool.query<LineageRow>(
      "SELECT source_trace_id, replayed_from_span_id FROM traces WHERE project_id = $1 AND trace_id = $2",
      [projectId, traceId],
    );
    return result.rows[0];
  }

  function lineageAttributes(source: string, fromSpan: string): Record<string, unknown> {
    return {
      "reincarn8.replay.source_trace_id": source,
      "reincarn8.replay.from_span_id": fromSpan,
      "reincarn8.replay.mode": "live",
    };
  }

  function rootSpan(traceId: TraceId, attributes: Record<string, unknown>, spanId = "d000000000000001") {
    return {
      traceId,
      spanId,
      name: "agent",
      kind: "agent",
      status: "ok",
      startTime: "2026-06-01T00:00:00.000Z",
      endTime: "2026-06-01T00:00:05.000Z",
      attributes,
    };
  }

  test("lineage comes from the root span's replay attributes, and malformed values are ignored", async () => {
    const projectId = await newProject();
    const source = newTraceId();
    const [good, badTrace, badSpan, upper, childOnly, late] = Array.from({ length: 6 }, () => newTraceId());

    await tracing.ingestSpans(
      projectId,
      validated([
        rootSpan(good, lineageAttributes(source, "d00000000000000a")),
        rootSpan(badTrace, lineageAttributes("not-a-trace", "d00000000000000a")),
        rootSpan(badSpan, lineageAttributes(source, "d00000000000000")),
        rootSpan(upper, lineageAttributes(source.toUpperCase().replace(/^./, "A"), "d00000000000000a")),
        rootSpan(childOnly, {}),
        {
          ...rootSpan(childOnly, lineageAttributes(source, "d00000000000000a"), "d000000000000002"),
          parentSpanId: "d000000000000001",
        },
        // The root of `late` arrives in a later batch than its child.
        {
          ...rootSpan(late, {}, "d000000000000002"),
          parentSpanId: "d000000000000001",
        },
      ]),
    );
    assert.deepEqual(await readLineage(projectId, late), { source_trace_id: null, replayed_from_span_id: null });
    await tracing.ingestSpans(projectId, validated([rootSpan(late, lineageAttributes(source, "d00000000000000b"))]));

    assert.deepEqual(await readLineage(projectId, good), {
      source_trace_id: source,
      replayed_from_span_id: "d00000000000000a",
    });
    for (const traceId of [badTrace, badSpan, upper, childOnly]) {
      assert.deepEqual(await readLineage(projectId, traceId), { source_trace_id: null, replayed_from_span_id: null });
    }
    assert.deepEqual(await readLineage(projectId, late), {
      source_trace_id: source,
      replayed_from_span_id: "d00000000000000b",
    });

    const detail = await getTraceDetail(projectId, good, { repository: tracing });
    assert.deepEqual(detail?.trace.replayOf, { traceId: source, spanId: "d00000000000000a" });
    // The malformed values are still on the span.
    const kept = await getSpan(projectId, badTrace, "d000000000000001", { repository: tracing });
    assert.equal(kept?.attributes["reincarn8.replay.source_trace_id"], "not-a-trace");
  });

  test("the traces table rejects malformed lineage and half a pair", async () => {
    const projectId = await newProject();
    const traceId = newTraceId();
    await tracing.ingestSpans(projectId, validated([rootSpan(traceId, {})]));
    const set = (source: string | null, fromSpan: string | null) =>
      pool.query(
        "UPDATE traces SET source_trace_id = $3, replayed_from_span_id = $4 WHERE project_id = $1 AND trace_id = $2",
        [projectId, traceId, source, fromSpan],
      );

    await assert.rejects(set("XYZ", "d000000000000001"), /traces_source_trace_id_chk/);
    await assert.rejects(set(newTraceId(), "D000000000000001"), /traces_replayed_from_span_id_chk/);
    await assert.rejects(set(newTraceId(), null), /traces_lineage_pair_chk/);
    await set(newTraceId(), "d000000000000001");
  });

  test("migration 005's backfill sets lineage from root spans stored before it", async () => {
    const projectId = await newProject();
    const source = newTraceId();
    const [replay, plain] = [newTraceId(), newTraceId()];
    await tracing.ingestSpans(
      projectId,
      validated([rootSpan(replay, lineageAttributes(source, "d00000000000000a")), rootSpan(plain, {})]),
    );
    const migration = fs.readFileSync(path.join(MIGRATIONS_DIR, "005_add_trace_lineage.sql"), "utf8");
    const backfill = migration.slice(migration.indexOf("UPDATE traces AS t"));
    assert.match(backfill, /^UPDATE traces AS t[\s\S]+;\s*$/);

    // As a database migrated before 005 would hold them: with the attribute
    // names from before the rename to Reincarn8, which migrations 009 and 010 change
    // later. In one transaction, so the test of those cannot change them first.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "UPDATE traces SET source_trace_id = NULL, replayed_from_span_id = NULL WHERE project_id = $1",
        [projectId],
      );
      await client.query("UPDATE spans SET attributes = $3 WHERE project_id = $1 AND trace_id = $2", [
        projectId,
        replay,
        { "agenttrace.replay.source_trace_id": source, "agenttrace.replay.from_span_id": "d00000000000000a" },
      ]);
      await client.query(backfill);
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    assert.deepEqual(await readLineage(projectId, replay), {
      source_trace_id: source,
      replayed_from_span_id: "d00000000000000a",
    });
    assert.deepEqual(await readLineage(projectId, plain), { source_trace_id: null, replayed_from_span_id: null });
  });

  test("listTraces filters by replayOf and pages it through its cursor", async () => {
    const projectId = await newProject();
    const source = newTraceId();
    const at = (second: number) => `2026-06-02T00:00:${String(second).padStart(2, "0")}.000Z`;
    const replays = [1, 2, 2, 3, 4].map((second) => ({ traceId: newTraceId(), second }));
    await tracing.ingestSpans(
      projectId,
      validated([
        ...replays.map(({ traceId, second }) => ({
          ...rootSpan(traceId, lineageAttributes(source, "d00000000000000a")),
          startTime: at(second),
          endTime: at(second),
        })),
        { ...rootSpan(newTraceId(), lineageAttributes(newTraceId(), "d00000000000000a")), startTime: at(5), endTime: at(5) },
        { ...rootSpan(newTraceId(), {}), startTime: at(6), endTime: at(6) },
      ]),
    );
    const expected = [...replays]
      .sort((a, b) => (a.second === b.second ? b.traceId.localeCompare(a.traceId) : b.second - a.second))
      .map((replay) => replay.traceId);

    const filter = { ...NO_TRACE_FILTER, replayOf: source };
    const seen: string[] = [];
    let cursor: TraceCursor | null = null;
    do {
      const page: TracePage = await listTraces(projectId, { limit: 2, after: cursor, filter }, { repository: tracing });
      seen.push(...page.traces.map((trace) => trace.traceId));
      const decoded = page.nextCursor === null ? null : decodeCursor(page.nextCursor);
      assert.ok(page.nextCursor === null || decoded?.filterKey === traceFilterKey(filter));
      cursor = decoded?.position ?? null;
    } while (cursor !== null);

    assert.deepEqual(seen, expected);
  });

  test("a replayOf list query walks the partial lineage index in order, with no sort step", async () => {
    const projectId = await newProject();
    const { text, values } = buildListTracesQuery(projectId, {
      limit: 21,
      after: { startTime: KEYSET_AFTER[0], traceId: KEYSET_AFTER[1] },
      filter: { status: null, nameContains: null, replayOf: newTraceId() },
    });
    const plan = await indexOrderPlan(text, values);

    assert.match(plan, /Index (Only )?Scan using traces_project_source_idx/);
    assert.doesNotMatch(plan, /Sort/);
  });

  test("the diff compares stored payloads by hash: key order does not matter, null is not absent", async () => {
    const projectId = await newProject();
    const [base, head] = [newTraceId(), newTraceId()];
    const child = (traceId: TraceId, spanId: string, name: string, payloads: Record<string, unknown>) => ({
      traceId,
      spanId,
      parentSpanId: "d000000000000001",
      name,
      kind: "tool",
      status: "ok",
      startTime: "2026-06-01T00:00:01.000Z",
      endTime: "2026-06-01T00:00:02.000Z",
      ...payloads,
    });
    await tracing.ingestSpans(
      projectId,
      validated([
        rootSpan(base, {}),
        child(base, "d000000000000002", "reordered", { input: { b: 1, a: [1, { y: 2, x: "é😀\t" }] } }),
        child(base, "d000000000000003", "null-vs-absent", { output: null }),
        child(base, "d000000000000004", "null-vs-value", { output: null }),
        child(base, "d000000000000005", "value-vs-value", { output: { n: 1 } }),
        rootSpan(head, {}),
        child(head, "d000000000000002", "reordered", { input: { a: [1, { x: "é😀\t", y: 2 }], b: 1 } }),
        child(head, "d000000000000003", "null-vs-absent", {}),
        child(head, "d000000000000004", "null-vs-value", { output: "now a value" }),
        child(head, "d000000000000005", "value-vs-value", { output: { n: 2 } }),
      ]),
    );

    const result = await getDiff(projectId, base, head, { repository: tracing });
    assert.ok(result.ok);
    const states = Object.fromEntries(
      result.diff.rows.map((row) => [row.base?.name ?? row.head?.name, [row.state, row.changes.join(",")]]),
    );

    assert.equal(result.diff.relation, "unrelated");
    assert.deepEqual(states, {
      agent: ["same", ""],
      reordered: ["same", ""],
      "null-vs-absent": ["same", ""],
      "null-vs-value": ["changed", "output"],
      "value-vs-value": ["changed", "output"],
    });
    const nullVsAbsent = result.diff.rows.find((row) => row.base?.name === "null-vs-absent");
    assert.equal(nullVsAbsent?.base?.hasOutput, true);
    assert.equal(nullVsAbsent?.head?.hasOutput, false);
  });

  test("getDiff is not found for another project's trace", async () => {
    const projectId = await newProject();
    const other = await newProject();
    const [mine, theirs] = [newTraceId(), newTraceId()];
    await tracing.ingestSpans(projectId, validated([rootSpan(mine, {})]));
    await tracing.ingestSpans(other, validated([rootSpan(theirs, {})]));

    assert.deepEqual(await getDiff(projectId, mine, theirs, { repository: tracing }), {
      ok: false,
      missingTraceId: theirs,
    });
    assert.deepEqual(await getDiff(projectId, theirs, mine, { repository: tracing }), {
      ok: false,
      missingTraceId: theirs,
    });
  });

  // The strict bound is for a quiet machine: REINCARN8_PERF=1 holds it. By
  // default the bound is loose, so a loaded CI runner or laptop does not fail
  // the suite; a slow diff still shows in the logged median.
  const strictPerf = process.env.REINCARN8_PERF === "1";
  const boundMs = strictPerf ? 300 : 2000;
  test(`a 2,000-span replay diffs in under ${boundMs} ms${strictPerf ? " (REINCARN8_PERF=1)" : " (300 ms with REINCARN8_PERF=1)"}`, async (t) => {
    const projectId = await newProject();
    const [base, head] = [newTraceId(), newTraceId()];
    const COUNT = 2000;
    const spanId = (prefix: string, index: number) => `${prefix}${index.toString(16).padStart(15, "0")}`;
    // An agent with 40 steps of 50 spans each: a root, then 49 children.
    const spansOf = (traceId: TraceId, prefix: string, replay: boolean) =>
      Array.from({ length: COUNT }, (_, index) => {
        const step = Math.floor(index / 50);
        const isStepRoot = index % 50 === 0;
        const start = Date.UTC(2026, 5, 3) + index * 10;
        return {
          traceId,
          spanId: spanId(prefix, index),
          parentSpanId: index === 0 ? null : isStepRoot ? spanId(prefix, 0) : spanId(prefix, step * 50),
          name: index === 0 ? "agent" : isStepRoot ? `step-${step}` : `call-${index % 50}`,
          kind: index === 0 ? "agent" : index % 3 === 0 ? "llm" : "tool",
          status: "ok",
          startTime: new Date(start).toISOString(),
          endTime: new Date(start + 5).toISOString(),
          sequence: index,
          input: { step, index, text: "x".repeat(200) },
          output: { result: replay && index > 1000 ? "changed" : "same", text: "y".repeat(200) },
          inputTokens: 10,
          outputTokens: 5,
          costUsd: 0.0001,
          attributes: replay
            ? {
                "reincarn8.replay.source_span_id": spanId("b", index),
                "reincarn8.replay.mode": index < 1000 && index % 50 !== 0 && index !== 0 ? "cached" : "live",
                ...(index === 0 ? lineageAttributes(base, spanId("b", 1000)) : {}),
              }
            : {},
        };
      });
    for (const [traceId, prefix, replay] of [
      [base, "b", false],
      [head, "c", true],
    ] as const) {
      // A batch holds at most 1,000 spans.
      const spans = spansOf(traceId, prefix, replay);
      await tracing.ingestSpans(projectId, validated(spans.slice(0, 1000)));
      await tracing.ingestSpans(projectId, validated(spans.slice(1000)));
    }

    // One warm-up, then the median of five.
    await getDiff(projectId, base, head, { repository: tracing });
    const timings: number[] = [];
    let rows = 0;
    for (let run = 0; run < 5; run += 1) {
      const started = performance.now();
      const result = await getDiff(projectId, base, head, { repository: tracing });
      timings.push(performance.now() - started);
      assert.ok(result.ok);
      rows = result.diff.rows.length;
      assert.equal(result.diff.relation, "replay");
    }
    const median = [...timings].sort((a, b) => a - b)[2] ?? Infinity;
    const message = `2,000-span diff (${rows} rows), median of 5: ${median.toFixed(1)} ms against a ${boundMs} ms bound; runs: ${timings.map((ms) => ms.toFixed(1)).join(", ")} ms`;
    t.diagnostic(message);
    console.log(message);

    assert.equal(rows, COUNT);
    assert.ok(median < boundMs, message);
  });
});
