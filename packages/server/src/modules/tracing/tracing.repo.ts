import type { Pool, PoolClient } from "pg";

import type { JsonObject, JsonValue } from "../../shared/json";
import { COST_NOTES } from "./types";
import type {
  CostNote,
  CostSource,
  DiffSource,
  DiffSpan,
  IngestResult,
  IngestSpan,
  ProjectId,
  SpanError,
  SpanId,
  SpanKind,
  SpanOutline,
  SpanStatus,
  StoredSpan,
  TraceId,
  TraceListQuery,
  TraceSummary,
} from "./types";

export interface StoredTrace {
  trace: TraceSummary;
  spans: StoredSpan[];
}

export interface StoredTraceOutline {
  trace: TraceSummary;
  spans: SpanOutline[];
}

/** Every method is scoped to one project: no query can read another's rows. */
export interface TracingRepository {
  ingestSpans(projectId: ProjectId, spans: readonly IngestSpan[]): Promise<IngestResult>;
  /**
   * Newest first: started_at DESC, then trace_id DESC. `query.limit` rows
   * at most, after `query.after`, matching `query.filter`.
   */
  listTraces(projectId: ProjectId, query: TraceListQuery): Promise<TraceSummary[]>;
  /** The trace and all its spans, or null if this project has no such trace. */
  getTrace(projectId: ProjectId, traceId: TraceId): Promise<StoredTrace | null>;
  /** Like getTrace, but the spans come without input, output and attributes. */
  getTraceOutline(projectId: ProjectId, traceId: TraceId): Promise<StoredTraceOutline | null>;
  /** One span with every field, or null if this project has no such span in that trace. */
  getSpan(projectId: ProjectId, traceId: TraceId, spanId: SpanId): Promise<StoredSpan | null>;
  /**
   * Two traces as GET /v1/diff compares them, read in one snapshot: their
   * summaries and spans, payloads replaced by hashes. Null for a trace this
   * project does not have.
   */
  getDiffSources(
    projectId: ProjectId,
    baseTraceId: TraceId,
    headTraceId: TraceId,
  ): Promise<{ base: DiffSource | null; head: DiffSource | null }>;
}

/**
 * Escapes LIKE's wildcards (`%`, `_`) and its escape character (`\`)
 * so user text matches literally. Used with `ESCAPE '\'`.
 */
export function escapeLikePattern(text: string): string {
  return text.replace(/[\\%_]/g, (character) => `\\${character}`);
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
 * All spans arrive as one JSON array parameter, which keeps a 1000-span
 * batch far below Postgres's 65,535 bind-parameter limit.
 *
 * JSON, not JSONB: input and output are stored as the text they were sent
 * with, so a replay serves objects back with their keys in the order the
 * program made them (see migration 006). error and attributes are JSONB.
 *
 * json_array_elements plus `->` is used instead of json_to_recordset
 * because the latter turns a JSON null into SQL NULL: `s->'input'` is SQL
 * NULL when the key is absent ("not recorded") and a JSON null when it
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
    model, provider, input_tokens, output_tokens, cost_usd, cost_source, cost_note, attributes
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
    NULLIF((s->'error')::jsonb, 'null'::jsonb),
    s->>'model',
    s->>'provider',
    (s->>'inputTokens')::integer,
    (s->>'outputTokens')::integer,
    (s->>'costUsd')::numeric,
    s->>'costSource',
    s->>'costNote',
    (s->'attributes')::jsonb
  FROM json_array_elements($2::json) AS s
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
 *
 * The trace's cost_source is 'estimated' when any span's cost is, so a
 * total that counts an estimate is marked as one. A span stored before
 * migration 007 has a NULL source next to a reported cost.
 *
 * Lineage (source_trace_id, replayed_from_span_id) comes from the root
 * span's agenttrace.replay.* attributes, and only when both are ids: a
 * malformed value is ignored, never a reason to reject the span.
 */
const UPSERT_TRACE_SUMMARIES_SQL = `
  INSERT INTO traces (
    project_id, trace_id, name, root_span_id, status, started_at, ended_at,
    span_count, error_count, input_tokens, output_tokens, cost_usd, cost_source,
    source_trace_id, replayed_from_span_id, updated_at
  )
  SELECT
    summary.project_id, summary.trace_id, summary.name, summary.root_span_id, summary.status,
    summary.started_at, summary.ended_at, summary.span_count, summary.error_count,
    summary.input_tokens, summary.output_tokens, summary.cost_usd, summary.cost_source,
    CASE WHEN lineage.lineage_ok THEN summary.root_attributes->>'agenttrace.replay.source_trace_id' END,
    CASE WHEN lineage.lineage_ok THEN summary.root_attributes->>'agenttrace.replay.from_span_id' END,
    now()
  FROM (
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
    CASE
      WHEN bool_or(s.cost_source = 'estimated') THEN 'estimated'
      WHEN bool_or(s.cost_usd IS NOT NULL) THEN 'reported'
    END,
    (array_agg(s.attributes ORDER BY s.started_at, s.sequence NULLS LAST, s.span_id)
      FILTER (WHERE s.parent_span_id IS NULL))[1]
  FROM spans AS s
  WHERE s.project_id = $1::uuid AND s.trace_id = ANY ($2::text[])
  GROUP BY s.project_id, s.trace_id
  ) AS summary (
    project_id, trace_id, name, root_span_id, status, started_at, ended_at,
    span_count, error_count, input_tokens, output_tokens, cost_usd, cost_source, root_attributes
  )
  CROSS JOIN LATERAL (
    SELECT COALESCE(
      summary.root_attributes->>'agenttrace.replay.source_trace_id' ~ '^[0-9a-f]{32}$'
        AND summary.root_attributes->>'agenttrace.replay.from_span_id' ~ '^[0-9a-f]{16}$',
      false
    ) AS lineage_ok
  ) AS lineage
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
    cost_source = EXCLUDED.cost_source,
    source_trace_id = EXCLUDED.source_trace_id,
    replayed_from_span_id = EXCLUDED.replayed_from_span_id,
    updated_at = EXCLUDED.updated_at`;

/**
 * A trace's LLM span counts, joined to a traces row aliased t. They are
 * worked out when the trace is read, not stored with its summary, so
 * every trace has them, older ones included, with no schema change.
 *
 * Unpriced: an LLM call that was made (no agenttrace.replay.mode, or
 * "live", as the estimator reads it) and reports a token count, with no
 * cost. That is exactly the spans the estimator gives a cost_note, plus
 * those stored before cost notes or with estimation off. The notes come
 * back counted, as a JSON object, for mostCommonCostNote: picking the
 * most common in SQL would put a sort in every trace's plan.
 *
 * Each trace's LLM spans are read through the spans primary key, which
 * also passes over its other spans. Measured on a list page of 50: about
 * 10 ms more for traces of 50 spans, about 130 ms more for traces of
 * 2,000 spans, a quarter of them LLM calls. A partial index on LLM spans
 * would cut the second to about 40 ms; it is left out until that matters.
 */
const LLM_COUNTS = `
  CROSS JOIN LATERAL (
    SELECT
      COALESCE(sum(g.spans), 0)::int AS llm_span_count,
      COALESCE(sum(g.unpriced), 0)::int AS unpriced_llm_span_count,
      jsonb_object_agg(g.cost_note, g.spans) FILTER (WHERE g.cost_note IS NOT NULL) AS unpriced_cost_notes
    FROM (
      SELECT
        s.cost_note,
        count(*) AS spans,
        count(*) FILTER (
          WHERE s.cost_usd IS NULL
            AND (s.input_tokens IS NOT NULL OR s.output_tokens IS NOT NULL)
            AND (s.attributes->'agenttrace.replay.mode' IS NULL
              OR s.attributes->'agenttrace.replay.mode' = '"live"'::jsonb)
        ) AS unpriced
      FROM spans AS s
      WHERE s.project_id = t.project_id AND s.trace_id = t.trace_id AND s.kind = 'llm'
      GROUP BY s.cost_note
    ) AS g
  ) AS llm`;

const TRACE_COLUMNS = `
  t.trace_id, t.name, t.root_span_id, t.status, t.started_at, t.ended_at, t.span_count,
  t.error_count, t.input_tokens, t.output_tokens, t.cost_usd, t.cost_source, t.updated_at,
  t.source_trace_id, t.replayed_from_span_id,
  llm.llm_span_count, llm.unpriced_llm_span_count, llm.unpriced_cost_notes`;

/**
 * Keyset pagination: the row comparison matches the index order
 * (project_id, started_at DESC, trace_id DESC), so each page is an index
 * range scan however deep it is, unlike OFFSET.
 *
 * The SQL is put together from fixed fragments only; every value, the
 * user's search text included, is a bind parameter. Filters are checked
 * while walking that index, which stops once a page is full: cheap when
 * matches are common, a longer scan when they are rare.
 */
export function buildListTracesQuery(
  projectId: ProjectId,
  { limit, after, filter }: TraceListQuery,
): { text: string; values: unknown[] } {
  const values: unknown[] = [projectId, limit];
  const conditions = ["t.project_id = $1::uuid"];
  const parameter = (value: unknown): string => {
    values.push(value);
    return `$${values.length}`;
  };

  if (after !== null) {
    const startTime = parameter(after.startTime);
    const traceId = parameter(after.traceId);
    conditions.push(`(t.started_at, t.trace_id) < (${startTime}::timestamptz, ${traceId}::text)`);
  }
  if (filter.status !== null) {
    conditions.push(`t.status = ${parameter(filter.status)}`);
  }
  if (filter.nameContains !== null) {
    conditions.push(
      `t.name ILIKE '%' || ${parameter(escapeLikePattern(filter.nameContains))} || '%' ESCAPE '\\'`,
    );
  }
  // Implies source_trace_id IS NOT NULL, so traces_project_source_idx
  // serves this in index order.
  const replayOf = filter.replayOf ?? null;
  if (replayOf !== null) {
    conditions.push(`t.source_trace_id = ${parameter(replayOf)}`);
  }

  return {
    // The counts join each row as the index walk yields it, so LIMIT stops
    // both, and they are worked out for the page's traces only.
    text: `
  SELECT ${TRACE_COLUMNS}
  FROM traces AS t
  ${LLM_COUNTS}
  WHERE ${conditions.join(" AND ")}
  ORDER BY t.started_at DESC, t.trace_id DESC
  LIMIT $2`,
    values,
  };
}

const GET_TRACE_SQL = `
  SELECT ${TRACE_COLUMNS}
  FROM traces AS t
  ${LLM_COUNTS}
  WHERE t.project_id = $1::uuid AND t.trace_id = $2`;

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
         error, model, provider, input_tokens, output_tokens, cost_usd, cost_source, cost_note, attributes
  FROM spans
  WHERE project_id = $1::uuid AND trace_id = $2
  ORDER BY started_at, sequence NULLS LAST, span_id`;

/**
 * GET_SPANS_SQL without the payload columns. payload_bytes is the size of
 * what was left out as JSONB's text form, which spaces things slightly
 * differently from the JSON a client receives, hence "approximate".
 * replay_mode is the one attribute kept, so a client can tell a replay's
 * served step from a call that was made: a string as is, any other value
 * as its JSON text. A JSON null reads "null", not as no mode, because the
 * estimator and the unpriced count take any value but "live" as a replay
 * step.
 */
const GET_SPAN_OUTLINES_SQL = `
  SELECT trace_id, span_id, parent_span_id, name, kind, status, started_at, ended_at, sequence,
         input IS NOT NULL AS has_input, output IS NOT NULL AS has_output,
         COALESCE(octet_length(input::text), 0)::bigint
           + COALESCE(octet_length(output::text), 0)::bigint
           + octet_length(attributes::text)::bigint AS payload_bytes,
         error, model, provider, input_tokens, output_tokens, cost_usd, cost_source, cost_note,
         CASE jsonb_typeof(attributes->'agenttrace.replay.mode')
           WHEN 'string' THEN attributes->>'agenttrace.replay.mode'
           ELSE (attributes->'agenttrace.replay.mode')::text
         END AS replay_mode
  FROM spans
  WHERE project_id = $1::uuid AND trace_id = $2
  ORDER BY started_at, sequence NULLS LAST, span_id`;

/** A primary-key lookup. */
const GET_SPAN_SQL = `
  SELECT trace_id, span_id, parent_span_id, name, kind, status, started_at, ended_at, sequence,
         input IS NOT NULL AS has_input, input,
         output IS NOT NULL AS has_output, output,
         error, model, provider, input_tokens, output_tokens, cost_usd, cost_source, cost_note, attributes
  FROM spans
  WHERE project_id = $1::uuid AND trace_id = $2 AND span_id = $3`;

/**
 * The spans of a trace for the diff, in the order of GET_SPANS_SQL. No
 * payloads: md5 of each payload's JSONB text instead (normalized, so equal
 * values hash equally whatever their key order), NULL when not recorded.
 */
const GET_DIFF_SPANS_SQL = `
  SELECT span_id, parent_span_id, name, kind, status, started_at, ended_at, sequence,
         error->>'type' AS error_type, error->>'message' AS error_message,
         model, provider, input_tokens, output_tokens, cost_usd, cost_source,
         md5(input::jsonb::text) AS input_hash, md5(output::jsonb::text) AS output_hash,
         attributes->>'agenttrace.replay.source_span_id' AS replay_source_span_id,
         attributes->>'agenttrace.replay.mode' AS replay_mode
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
  cost_source: CostSource | null;
  updated_at: Date;
  source_trace_id: TraceId | null;
  replayed_from_span_id: SpanId | null;
  llm_span_count: number;
  unpriced_llm_span_count: number;
  /** Spans per cost note; null when no LLM span has one. */
  unpriced_cost_notes: Record<string, number> | null;
}

interface DiffSpanRow {
  span_id: SpanId;
  parent_span_id: SpanId | null;
  name: string;
  kind: SpanKind;
  status: SpanStatus;
  started_at: Date;
  ended_at: Date;
  sequence: number | null;
  error_type: string | null;
  error_message: string | null;
  model: string | null;
  provider: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: string | null;
  cost_source: CostSource | null;
  input_hash: string | null;
  output_hash: string | null;
  replay_source_span_id: string | null;
  replay_mode: string | null;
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
  cost_source: CostSource | null;
  cost_note: string | null;
  attributes: JsonObject;
}

type SpanOutlineRow = Omit<SpanRow, "input" | "output" | "attributes"> & {
  payload_bytes: string;
  replay_mode: string | null;
};

/**
 * BIGINT and NUMERIC as numbers. Token sums stay far below 2^53, and cost
 * is a float in the API anyway; clients wanting exact decimal arithmetic
 * should sum span costs themselves.
 */
function toNumberOrNull(value: string | null): number | null {
  return value === null ? null : Number(value);
}

/**
 * A row's cost source. Rows stored before migration 007 have none next to
 * a cost, which the client reported: the server did not estimate then.
 */
function toCostSource(source: CostSource | null, costUsd: string | null): CostSource | null {
  return source ?? (costUsd === null ? null : "reported");
}

/**
 * The note most of a trace's unpriced LLM spans have, from spans per
 * note; a tie goes to the code that sorts first. Codes this server does
 * not know are left out, as toCostNote leaves them out of a span.
 */
export function mostCommonCostNote(counts: Readonly<Record<string, number>>): CostNote | null {
  let top: CostNote | null = null;
  let topCount = 0;
  for (const note of [...COST_NOTES].sort()) {
    const count = Object.hasOwn(counts, note) ? (counts[note] ?? 0) : 0;
    if (count > topCount) {
      top = note;
      topCount = count;
    }
  }
  return top;
}

/** A row's cost note; one this server does not know reads as none. */
function toCostNote(note: string | null): CostNote | null {
  return COST_NOTES.find((known) => known === note) ?? null;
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
    costSource: toCostSource(row.cost_source, row.cost_usd),
    llmSpanCount: row.llm_span_count,
    unpricedLlmSpanCount: row.unpriced_llm_span_count,
    unpricedCostNote: mostCommonCostNote(row.unpriced_cost_notes ?? {}),
    updatedAt: row.updated_at.toISOString(),
    replayOf:
      row.source_trace_id !== null && row.replayed_from_span_id !== null
        ? { traceId: row.source_trace_id, spanId: row.replayed_from_span_id }
        : null,
  };
}

function toDiffSpan(row: DiffSpanRow): DiffSpan {
  return {
    spanId: row.span_id,
    parentSpanId: row.parent_span_id,
    name: row.name,
    kind: row.kind,
    status: row.status,
    startTime: row.started_at.toISOString(),
    endTime: row.ended_at.toISOString(),
    durationMs: row.ended_at.getTime() - row.started_at.getTime(),
    sequence: row.sequence,
    errorType: row.error_type,
    errorMessage: row.error_message,
    model: row.model,
    provider: row.provider,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    costUsd: toNumberOrNull(row.cost_usd),
    costSource: toCostSource(row.cost_source, row.cost_usd),
    inputHash: row.input_hash,
    outputHash: row.output_hash,
    replaySourceSpanId: row.replay_source_span_id,
    replayMode: row.replay_mode,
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
    costSource: toCostSource(row.cost_source, row.cost_usd),
    costNote: toCostNote(row.cost_note),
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

function toSpanOutline(row: SpanOutlineRow): SpanOutline {
  return {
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
    costSource: toCostSource(row.cost_source, row.cost_usd),
    costNote: toCostNote(row.cost_note),
    hasInput: row.has_input,
    hasOutput: row.has_output,
    payloadBytes: Number(row.payload_bytes),
    replayMode: row.replay_mode,
  };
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

    async listTraces(projectId, query) {
      const { text, values } = buildListTracesQuery(projectId, query);
      const result = await pool.query<TraceRow>(text, values);
      return result.rows.map(toTraceSummary);
    },

    getTrace(projectId, traceId) {
      return readTrace(pool, projectId, traceId, GET_SPANS_SQL, toStoredSpan);
    },

    getTraceOutline(projectId, traceId) {
      return readTrace(pool, projectId, traceId, GET_SPAN_OUTLINES_SQL, toSpanOutline);
    },

    async getSpan(projectId, traceId, spanId) {
      const result = await pool.query<SpanRow>(GET_SPAN_SQL, [projectId, traceId, spanId]);
      const row = result.rows[0];
      return row === undefined ? null : toStoredSpan(row);
    },

    async getDiffSources(projectId, baseTraceId, headTraceId) {
      return inSnapshot(pool, async (client) => {
        const read = (traceId: TraceId): Promise<DiffSource | null> =>
          readTraceIn(client, projectId, traceId, GET_DIFF_SPANS_SQL, toDiffSpan);
        const base = await read(baseTraceId);
        const head = base === null ? null : await read(headTraceId);
        return { base, head };
      });
    },
  };
}

/**
 * Runs `work` in one REPEATABLE READ, read-only transaction on a client of
 * its own, so everything it reads comes from one snapshot.
 */
async function inSnapshot<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let brokenConnection: Error | undefined;

  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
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
}

/**
 * Reads a trace's summary and its spans in one REPEATABLE READ snapshot, so
 * an ingest landing in between cannot make them disagree (say, a
 * spanCount of 3 next to 4 spans).
 */
async function readTrace<Row extends object, Span>(
  pool: Pool,
  projectId: ProjectId,
  traceId: TraceId,
  spansSql: string,
  toSpan: (row: Row) => Span,
): Promise<{ trace: TraceSummary; spans: Span[] } | null> {
  return inSnapshot(pool, (client) => readTraceIn(client, projectId, traceId, spansSql, toSpan));
}

/** A trace's summary and spans, read with `client`; null if the project has no such trace. */
async function readTraceIn<Row extends object, Span>(
  client: Pick<PoolClient, "query">,
  projectId: ProjectId,
  traceId: TraceId,
  spansSql: string,
  toSpan: (row: Row) => Span,
): Promise<{ trace: TraceSummary; spans: Span[] } | null> {
  const traceResult = await client.query<TraceRow>(GET_TRACE_SQL, [projectId, traceId]);
  const traceRow = traceResult.rows[0];
  if (traceRow === undefined) {
    return null;
  }
  const spanResult = await client.query<Row>(spansSql, [projectId, traceId]);
  return { trace: toTraceSummary(traceRow), spans: spanResult.rows.map(toSpan) };
}
