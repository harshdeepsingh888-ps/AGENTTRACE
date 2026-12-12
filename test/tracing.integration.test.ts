import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import { Pool } from "pg";

import { runMigrations } from "../src/config/migrate";
import { generateApiKey } from "../src/modules/auth/api-keys";
import { createApiKeysRepository, type ApiKeysRepository } from "../src/modules/auth/api-keys.repo";
import { validateSpanBatch } from "../src/modules/tracing/span-validation";
import { createTracingRepository, type TracingRepository } from "../src/modules/tracing/tracing.repo";
import type { IngestSpan, ProjectId, TraceId } from "../src/modules/tracing/types";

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
  function agentTrace(traceId: TraceId): Array<Record<string, unknown>> {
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
    status: "error",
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
    const spans = validated(agentTrace(traceId));

    assert.deepEqual(await tracing.ingestSpans(projectId, spans), { accepted: 3, duplicates: 0 });
    assert.deepEqual(await tracing.ingestSpans(projectId, spans), { accepted: 0, duplicates: 3 });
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
    const [root] = agentTrace(traceId);

    await tracing.ingestSpans(projectId, validated([{ ...root, name: "first" }]));
    await tracing.ingestSpans(projectId, validated([{ ...root, name: "second" }]));

    assert.equal((await readTrace(projectId, traceId))?.name, "first");
  });

  test("out-of-order batches give the same summary as in-order ones", async () => {
    const projectId = await newProject();
    const traceId = newTraceId();
    const [root, llm, tool] = agentTrace(traceId);

    // Children first: the trace exists, but has no root (so no name) yet.
    await tracing.ingestSpans(projectId, validated([tool]));
    const beforeRoot = await readTrace(projectId, traceId);
    assert.equal(beforeRoot?.name, null);
    assert.equal(beforeRoot?.root_span_id, null);
    assert.equal(beforeRoot?.status, "error");
    assert.equal(beforeRoot?.span_count, 1);

    await tracing.ingestSpans(projectId, validated([root]));
    await tracing.ingestSpans(projectId, validated([llm]));

    assert.deepEqual(await readTrace(projectId, traceId), EXPECTED_SUMMARY);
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
    const [root, llm, tool] = agentTrace(traceId);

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
        output: '{"items": [null], "answer": null}',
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

  test("the same ids in two projects are separate spans and traces", async () => {
    const projectA = await newProject();
    const projectB = await newProject();
    const traceId = newTraceId();
    const spans = validated(agentTrace(traceId));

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
    const [root, llm] = validated(agentTrace(traceId));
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
});
