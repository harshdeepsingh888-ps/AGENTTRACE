import type { Pool } from "pg";

import type { IngestResult, IngestSpan, ProjectId, TraceId } from "./types";

export interface TracingRepository {
  ingestSpans(projectId: ProjectId, spans: readonly IngestSpan[]): Promise<IngestResult>;
}

/**
 * First key of the two-int4 form of pg_advisory_xact_lock, used for
 * per-trace ingest locks. The two-int4 key space is separate from the
 * single-bigint one the migration runner locks in, so they cannot collide.
 */
const TRACE_LOCK_NAMESPACE = 41_022;

/**
 * Serializes concurrent ingests of the same trace for the rest of the
 * transaction. Without it, under READ COMMITTED, two batches for one trace
 * could each recompute the summary without seeing the other's uncommitted
 * spans, and the last commit would leave an undercount.
 *
 * Locks are taken in the order of `sortedTraceIds` (unnest preserves array
 * order), so two batches touching the same traces cannot deadlock. A hash
 * collision only serializes two unrelated traces, which is harmless.
 */
const LOCK_TRACES_SQL = `
  SELECT pg_advisory_xact_lock($1::int4, hashtext($2::text || '/' || trace_id))
  FROM unnest($3::text[]) AS trace_id`;

/**
 * All spans arrive as one JSONB array parameter, which keeps a 1000-span
 * batch far below Postgres's 65,535 bind-parameter limit.
 *
 * jsonb_array_elements plus `->` is used instead of jsonb_to_recordset
 * because the latter turns a JSON null into SQL NULL: `s->'input'` is SQL
 * NULL when the key is absent ("not recorded") and a JSONB null when it
 * was sent as null ("recorded as null"). `error` carries no such
 * distinction, so its JSON null becomes SQL NULL to satisfy
 * spans_status_error_chk.
 *
 * ON CONFLICT DO NOTHING makes retries safe: a span already stored keeps
 * its first-written content.
 */
const INSERT_SPANS_SQL = `
  INSERT INTO spans (
    project_id, trace_id, span_id, parent_span_id, name, kind, status,
    started_at, ended_at, input, output, error,
    model, provider, input_tokens, output_tokens, cost_usd, attributes
  )
  SELECT
    $1::uuid,
    s->>'traceId',
    s->>'spanId',
    s->>'parentSpanId',
    s->>'name',
    s->>'kind',
    s->>'status',
    (s->>'startTime')::timestamptz,
    (s->>'endTime')::timestamptz,
    s->'input',
    s->'output',
    NULLIF(s->'error', 'null'::jsonb),
    s->>'model',
    s->>'provider',
    (s->>'inputTokens')::integer,
    (s->>'outputTokens')::integer,
    (s->>'costUsd')::numeric,
    s->'attributes'
  FROM jsonb_array_elements($2::jsonb) AS s
  ON CONFLICT (project_id, trace_id, span_id) DO NOTHING`;

/**
 * Recomputes each touched trace's summary from all of its stored spans
 * rather than adjusting it incrementally, so the result does not depend on
 * the order spans and batches arrived in, and re-ingesting is a no-op.
 * The root is the span without a parent; when a buggy client sends
 * several, the earliest (then lowest span_id) wins.
 */
const UPSERT_TRACE_SUMMARIES_SQL = `
  INSERT INTO traces (
    project_id, trace_id, name, root_span_id, status, started_at, ended_at,
    span_count, error_count, input_tokens, output_tokens, cost_usd, updated_at
  )
  SELECT
    s.project_id,
    s.trace_id,
    (array_agg(s.name ORDER BY s.started_at, s.span_id)
      FILTER (WHERE s.parent_span_id IS NULL))[1],
    (array_agg(s.span_id ORDER BY s.started_at, s.span_id)
      FILTER (WHERE s.parent_span_id IS NULL))[1],
    CASE WHEN bool_or(s.status = 'error') THEN 'error' ELSE 'ok' END,
    min(s.started_at),
    max(s.ended_at),
    count(*),
    count(*) FILTER (WHERE s.status = 'error'),
    sum(s.input_tokens),
    sum(s.output_tokens),
    sum(s.cost_usd),
    now()
  FROM spans AS s
  WHERE s.project_id = $1::uuid AND s.trace_id = ANY ($2::text[])
  GROUP BY s.project_id, s.trace_id
  ON CONFLICT (project_id, trace_id) DO UPDATE SET
    name = EXCLUDED.name,
    root_span_id = EXCLUDED.root_span_id,
    status = EXCLUDED.status,
    started_at = EXCLUDED.started_at,
    ended_at = EXCLUDED.ended_at,
    span_count = EXCLUDED.span_count,
    error_count = EXCLUDED.error_count,
    input_tokens = EXCLUDED.input_tokens,
    output_tokens = EXCLUDED.output_tokens,
    cost_usd = EXCLUDED.cost_usd,
    updated_at = EXCLUDED.updated_at`;

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * Takes a Pool rather than importing the app's shared one, so integration
 * tests can point it at their own database.
 */
export function createTracingRepository(pool: Pool): TracingRepository {
  return {
    /**
     * Stores a validated batch in ONE transaction on a dedicated client
     * (pool.query could run each statement on a different connection, so
     * it cannot hold a transaction open): either every new span and every
     * touched trace summary is written, or nothing is.
     */
    async ingestSpans(projectId, spans) {
      const traceIds: TraceId[] = [...new Set(spans.map((span) => span.traceId))].sort();
      const client = await pool.connect();
      let brokenConnection: Error | undefined;

      try {
        await client.query("BEGIN");
        await client.query(LOCK_TRACES_SQL, [TRACE_LOCK_NAMESPACE, projectId, traceIds]);
        const inserted = await client.query(INSERT_SPANS_SQL, [projectId, JSON.stringify(spans)]);
        await client.query(UPSERT_TRACE_SUMMARIES_SQL, [projectId, traceIds]);
        await client.query("COMMIT");

        const accepted = inserted.rowCount ?? 0;
        return { accepted, duplicates: spans.length - accepted };
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          // The connection is in an unknown state; release(error) below
          // destroys it instead of returning it to the pool.
          brokenConnection = toError(rollbackError);
        }
        throw error;
      } finally {
        client.release(brokenConnection);
      }
    },
  };
}
