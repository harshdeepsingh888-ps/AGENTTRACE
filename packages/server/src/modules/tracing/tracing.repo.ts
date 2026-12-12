import type { Pool, PoolClient } from "pg";

import type { JsonObject, JsonValue } from "../../shared/json";
import type {
  IngestResult,
  IngestSpan,
  ProjectId,
  SpanError,
  SpanId,
  SpanKind,
  SpanStatus,
  StoredSpan,
  TraceCursor,
  TraceId,
  TraceSummary,
} from "./types";

export interface ListTracesQuery {
  /** Rows to return at most. */
  limit: number;
  /** Return only traces after this position in newest-first order. */
  after: TraceCursor | null;
}

export interface StoredTrace {
  trace: TraceSummary;
  spans: StoredSpan[];
}

/** Every method is scoped to one project: no query can read another's rows. */
export interface TracingRepository {
  ingestSpans(projectId: ProjectId, spans: readonly IngestSpan[]): Promise<IngestResult>;
  /** Newest first: started_at DESC, then trace_id DESC. */
  listTraces(projectId: ProjectId, query: ListTracesQuery): Promise<TraceSummary[]>;
  /** The trace and all its spans, or null if this project has no such trace. */
  getTrace(projectId: ProjectId, traceId: TraceId): Promise<StoredTrace | null>;
}

/**
 * First key of the two-int4 form of pg_advisory_xact_lock, used for
 * per-trace ingest locks. The two-int4 key space is separate from the
 * single-bigint one the migration runner locks in, so they cannot collide.
 */
export const TRACE_LOCK_NAMESPACE = 41_022;

/**
 * Serializes concurrent ingests of the same trace for the rest of the
 * transaction. Without it, under READ COMMITTED, two batches for one trace
 * could each recompute the summary without seeing the other's uncommitted
 * spans, and the last commit would leave an undercount.
 *
 * Locks are taken in ascending lock-key order, so two batches touching
 * overlapping traces queue on the same key first and cannot deadlock.
 * Sorting by the key, not the trace id, keeps that true when two trace
 * ids hash to the same key: the collision then only serializes two
 * unrelated traces, and taking one key twice in a transaction is allowed.
 *
 * The ORDER BY decides the order the locks are taken in because Postgres
 * evaluates volatile functions in the select list after sorting (in
 * EXPLAIN VERBOSE the lock call sits above the Sort). The integration suite
 * checks the order through pg_locks.
 */
const LOCK_TRACES_SQL = `
  SELECT pg_advisory_xact_lock($1::int4, k.lock_key)
  FROM (
    SELECT hashtext($2::text || '/' || trace_id) AS lock_key
    FROM unnest($3::text[]) AS trace_id
  ) AS k
  ORDER BY k.lock_key`;

/** Takes the per-trace ingest locks; exported so tests can check their order. */
export async function lockTraces(
  client: Pick<PoolClient, "query">,
  projectId: ProjectId,
  traceIds: readonly TraceId[],
): Promise<void> {
  await client.query(LOCK_TRACES_SQL, [TRACE_LOCK_NAMESPACE, projectId, traceIds]);
}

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
 * RETURNING lists only the spans actually inserted, which tells the
 * caller which traces changed.
 *
 * ON CONFLICT DO NOTHING makes retries safe: a span already stored keeps
 * its first-written content.
 */
const INSERT_SPANS_SQL = `
  INSERT INTO spans (
    project_id, trace_id, span_id, parent_span_id, name, kind, status,
    started_at, ended_at, sequence, input, output, error,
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
    (s->>'sequence')::integer,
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
  ON CONFLICT (project_id, trace_id, span_id) DO NOTHING
  RETURNING trace_id`;

/**
 * Recomputes each touched trace's summary from all of its stored spans
 * rather than adjusting it incrementally, so the result does not depend on
 * the order spans and batches arrived in, and re-ingesting is a no-op.
 * The root is the span without a parent; when a buggy client sends
 * several, the first in span order (see GET_SPANS_SQL) wins, so it is
 * also the first root of the trace tree.
 *
 * The trace's status is its root span's status: an agent that recovered
 * from a failed tool call succeeded, and error_count still records the
 * failure. Until the root arrives there is nothing to defer to, so the
 * trace counts as failed if any span received so far failed.
 */
const UPSERT_TRACE_SUMMARIES_SQL = `
  INSERT INTO traces (
    project_id, trace_id, name, root_span_id, status, started_at, ended_at,
    span_count, error_count, input_tokens, output_tokens, cost_usd, updated_at
  )
  SELECT
    s.project_id,
    s.trace_id,
    (array_agg(s.name ORDER BY s.started_at, s.sequence NULLS LAST, s.span_id)
      FILTER (WHERE s.parent_span_id IS NULL))[1],
    (array_agg(s.span_id ORDER BY s.started_at, s.sequence NULLS LAST, s.span_id)
      FILTER (WHERE s.parent_span_id IS NULL))[1],
    COALESCE(
      (array_agg(s.status ORDER BY s.started_at, s.sequence NULLS LAST, s.span_id)
        FILTER (WHERE s.parent_span_id IS NULL))[1],
      CASE WHEN bool_or(s.status = 'error') THEN 'error' ELSE 'ok' END
    ),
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

const TRACE_COLUMNS = `
  trace_id, name, root_span_id, status, started_at, ended_at, span_count,
  error_count, input_tokens, output_tokens, cost_usd, updated_at`;

/**
 * Keyset pagination: the row comparison matches the index order
 * (project_id, started_at DESC, trace_id DESC), so each page is an index
 * range scan however deep it is, unlike OFFSET.
 */
const LIST_TRACES_SQL = `
  SELECT ${TRACE_COLUMNS} FROM traces
  WHERE project_id = $1::uuid
  ORDER BY started_at DESC, trace_id DESC
  LIMIT $2`;

const LIST_TRACES_AFTER_SQL = `
  SELECT ${TRACE_COLUMNS} FROM traces
  WHERE project_id = $1::uuid AND (started_at, trace_id) < ($3::timestamptz, $4::text)
  ORDER BY started_at DESC, trace_id DESC
  LIMIT $2`;

const GET_TRACE_SQL = `
  SELECT ${TRACE_COLUMNS} FROM traces
  WHERE project_id = $1::uuid AND trace_id = $2`;

/**
 * node-postgres turns both SQL NULL and a JSONB null into JS null, so the
 * has_* flags carry the difference between "not recorded" and "recorded
 * as null".
 *
 * The order matches compareSpans in trace-tree.ts.
 */
const GET_SPANS_SQL = `
  SELECT trace_id, span_id, parent_span_id, name, kind, status, started_at, ended_at, sequence,
         input IS NOT NULL AS has_input, input,
         output IS NOT NULL AS has_output, output,
         error, model, provider, input_tokens, output_tokens, cost_usd, attributes
  FROM spans
  WHERE project_id = $1::uuid AND trace_id = $2
  ORDER BY started_at, sequence NULLS LAST, span_id`;

/** As node-postgres returns it: BIGINT and NUMERIC arrive as strings. */
interface TraceRow {
  trace_id: TraceId;
  name: string | null;
  root_span_id: SpanId | null;
  status: SpanStatus;
  started_at: Date;
  ended_at: Date;
  span_count: number;
  error_count: number;
  input_tokens: string | null;
  output_tokens: string | null;
  cost_usd: string | null;
  updated_at: Date;
}

interface SpanRow {
  trace_id: TraceId;
  span_id: SpanId;
  parent_span_id: SpanId | null;
  name: string;
  kind: SpanKind;
  status: SpanStatus;
  started_at: Date;
  ended_at: Date;
  sequence: number | null;
  has_input: boolean;
  input: JsonValue;
  has_output: boolean;
  output: JsonValue;
  error: SpanError | null;
  model: string | null;
  provider: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: string | null;
  attributes: JsonObject;
}

/**
 * BIGINT and NUMERIC as numbers. Token sums stay far below 2^53, and cost
 * is a float in the API anyway; clients wanting exact decimal arithmetic
 * should sum span costs themselves.
 */
function toNumberOrNull(value: string | null): number | null {
  return value === null ? null : Number(value);
}

function toTraceSummary(row: TraceRow): TraceSummary {
  return {
    traceId: row.trace_id,
    name: row.name,
    rootSpanId: row.root_span_id,
    status: row.status,
    startTime: row.started_at.toISOString(),
    endTime: row.ended_at.toISOString(),
    durationMs: row.ended_at.getTime() - row.started_at.getTime(),
    spanCount: row.span_count,
    errorCount: row.error_count,
    inputTokens: toNumberOrNull(row.input_tokens),
    outputTokens: toNumberOrNull(row.output_tokens),
    costUsd: toNumberOrNull(row.cost_usd),
    updatedAt: row.updated_at.toISOString(),
  };
}

function toStoredSpan(row: SpanRow): StoredSpan {
  const span: StoredSpan = {
    traceId: row.trace_id,
    spanId: row.span_id,
    parentSpanId: row.parent_span_id,
    name: row.name,
    kind: row.kind,
    status: row.status,
    startTime: row.started_at.toISOString(),
    endTime: row.ended_at.toISOString(),
    sequence: row.sequence,
    error: row.error,
    model: row.model,
    provider: row.provider,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    costUsd: toNumberOrNull(row.cost_usd),
    attributes: row.attributes,
  };

  // Absent means not recorded; a recorded null is kept as null.
  if (row.has_input) {
    span.input = row.input;
  }
  if (row.has_output) {
    span.output = row.output;
  }

  return span;
}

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
      const traceIds: TraceId[] = [...new Set(spans.map((span) => span.traceId))];
      const client = await pool.connect();
      let brokenConnection: Error | undefined;

      try {
        await client.query("BEGIN");
        await lockTraces(client, projectId, traceIds);
        const inserted = await client.query<{ trace_id: TraceId }>(INSERT_SPANS_SQL, [
          projectId,
          JSON.stringify(spans),
        ]);

        // Only traces that gained spans need a new summary; a pure retry
        // leaves summaries, including updated_at, untouched.
        const changedTraceIds = [...new Set(inserted.rows.map((row) => row.trace_id))];
        if (changedTraceIds.length > 0) {
          await client.query(UPSERT_TRACE_SUMMARIES_SQL, [projectId, changedTraceIds]);
        }
        await client.query("COMMIT");

        const accepted = inserted.rows.length;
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

    async listTraces(projectId, { limit, after }) {
      const result =
        after === null
          ? await pool.query<TraceRow>(LIST_TRACES_SQL, [projectId, limit])
          : await pool.query<TraceRow>(LIST_TRACES_AFTER_SQL, [
              projectId,
              limit,
              after.startTime,
              after.traceId,
            ]);

      return result.rows.map(toTraceSummary);
    },

    /**
     * Reads the summary and the spans in one REPEATABLE READ snapshot, so
     * an ingest landing in between cannot make them disagree (say, a
     * spanCount of 3 next to 4 spans).
     */
    async getTrace(projectId, traceId) {
      const client = await pool.connect();
      let brokenConnection: Error | undefined;

      try {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const traceResult = await client.query<TraceRow>(GET_TRACE_SQL, [projectId, traceId]);
        const traceRow = traceResult.rows[0];
        const spanResult =
          traceRow === undefined
            ? undefined
            : await client.query<SpanRow>(GET_SPANS_SQL, [projectId, traceId]);
        await client.query("COMMIT");

        if (traceRow === undefined || spanResult === undefined) {
          return null;
        }
        return { trace: toTraceSummary(traceRow), spans: spanResult.rows.map(toStoredSpan) };
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          brokenConnection = toError(rollbackError);
        }
        throw error;
      } finally {
        client.release(brokenConnection);
      }
    },
  };
}
