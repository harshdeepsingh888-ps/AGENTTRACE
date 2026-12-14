import { NotFoundError } from "../../shared/errors";
import type { JsonObject, JsonValue } from "../../shared/json";

export type ProjectId = string;
/** 32 lowercase hex characters, the OpenTelemetry trace id format. */
export type TraceId = string;
/** 16 lowercase hex characters, the OpenTelemetry span id format. */
export type SpanId = string;

export const SPAN_KINDS = ["agent", "llm", "tool", "retrieval", "function"] as const;
export type SpanKind = (typeof SPAN_KINDS)[number];

export const SPAN_STATUSES = ["ok", "error"] as const;
export type SpanStatus = (typeof SPAN_STATUSES)[number];

/**
 * Where a cost came from: "reported" by the client, or "estimated" by the
 * server at ingest from the price table (docs/COSTS.md).
 */
export const COST_SOURCES = ["reported", "estimated"] as const;
export type CostSource = (typeof COST_SOURCES)[number];

/**
 * Why an LLM span with token counts has no estimate, in the order the
 * estimator checks: the first that applies is the one given. See
 * docs/COSTS.md and docs/INGESTION_API.md.
 */
export const COST_NOTES = [
  "no_model",
  "no_token_count",
  "cache_count_invalid",
  "cache_exceeds_input",
  "unknown_model",
  "tier_invalid",
  "tier_unpriced",
  "long_context_unpriced",
  "cache_read_unpriced",
  "cache_write_unpriced",
  "too_large",
] as const;
export type CostNote = (typeof COST_NOTES)[number];

export type SpanError = {
  type?: string;
  message: string;
  stack?: string;
};

/**
 * A span that passed validation, normalized for storage: timestamps are
 * UTC ISO-8601 with millisecond precision, and optional scalars are null
 * when not set.
 *
 * `input` and `output` follow the "absent means not recorded" rule: the
 * key exists only when the client sent it, and its value may be a recorded
 * JSON null. Check them with hasOwnProperty, never truthiness.
 */
export interface IngestSpan {
  traceId: TraceId;
  spanId: SpanId;
  parentSpanId: SpanId | null;
  name: string;
  kind: SpanKind;
  status: SpanStatus;
  startTime: string;
  endTime: string;
  /**
   * Position among the trace's spans in the order they started, as the
   * client numbered them. Breaks ties between spans that started in the
   * same millisecond. Null when the client sent none.
   */
  sequence: number | null;
  input?: JsonValue;
  output?: JsonValue;
  /** Present exactly when status is "error". */
  error: SpanError | null;
  model: string | null;
  provider: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  /**
   * Set by the server, never by the client: "reported" when the client
   * sent costUsd, "estimated" when the server worked it out, null when
   * there is no cost.
   */
  costSource: CostSource | null;
  /**
   * Set by the server, never by the client: why an LLM span with token
   * counts got no estimate. Null when it has a cost, when estimation is
   * off, and for every other span.
   */
  costNote: CostNote | null;
  attributes: JsonObject;
}

export interface IngestResult {
  /** Spans stored by this request. */
  accepted: number;
  /** Spans already stored by an earlier request, left unchanged. */
  duplicates: number;
}

/** A stored span as the query API returns it: the ingested fields, read back. */
export type StoredSpan = IngestSpan;

/**
 * A span in a trace tree. Children are sorted by startTime, then sequence
 * (spans without one last), then spanId.
 */
export interface SpanNode extends StoredSpan {
  durationMs: number;
  children: SpanNode[];
}

/**
 * A span without its payloads, for GET /v1/traces/:traceId?payloads=false:
 * enough to draw the tree and the timeline and to mark failures, without
 * the prompts and responses that can make a full trace tens of megabytes.
 */
export interface SpanOutline extends Omit<StoredSpan, "input" | "output" | "attributes"> {
  /** Whether `input` was recorded (possibly as null). */
  hasInput: boolean;
  /** Whether `output` was recorded (possibly as null). */
  hasOutput: boolean;
  /**
   * Approximate size in bytes of what was left out (input, output and
   * attributes) as JSON text. A hint for clients, not an exact length.
   */
  payloadBytes: number;
  /**
   * The span's agenttrace.replay.mode attribute (cached, live or blocked
   * in a replay): a string as is, any other value as its JSON text, so a
   * JSON null is "null"; null only without one. The one attribute an
   * outline keeps, so a replay's served steps can be told apart.
   */
  replayMode: string | null;
}

/** A SpanOutline in a trace tree, ordered like SpanNode. */
export interface SpanOutlineNode extends SpanOutline {
  durationMs: number;
  children: SpanOutlineNode[];
}

/** One span with every stored field, for GET /v1/traces/:traceId/spans/:spanId. */
export interface SpanDetail extends StoredSpan {
  durationMs: number;
}

/** Where a replay came from: the trace it replayed, and the span it replayed from. */
export interface ReplayOf {
  traceId: TraceId;
  spanId: SpanId;
}

/** One row of the trace list, recomputed from the trace's spans on ingest. */
export interface TraceSummary {
  traceId: TraceId;
  /** The root span's name; null until the root span arrives. */
  name: string | null;
  rootSpanId: SpanId | null;
  /**
   * The root span's status. Until the root arrives, "error" if any span
   * received so far errored.
   */
  status: SpanStatus;
  /** Earliest span start. Can move earlier when late spans arrive. */
  startTime: string;
  /** Latest span end. */
  endTime: string;
  durationMs: number;
  spanCount: number;
  errorCount: number;
  /** Sums over the spans; null when no span recorded the value. */
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  /** "estimated" when any span's cost was, else "reported"; null without a cost. */
  costSource: CostSource | null;
  /** Spans of kind "llm". */
  llmSpanCount: number;
  /**
   * LLM spans that costUsd leaves out: calls that were made (not a replay's
   * served or blocked step) and report token counts, but have no cost. The
   * ones stored with estimation on have a costNote; this also counts those
   * stored before cost notes or with estimation off.
   */
  unpricedLlmSpanCount: number;
  /** The most common costNote among those; null when none has one. */
  unpricedCostNote: CostNote | null;
  /** When a new span last arrived. Retries of stored spans do not change it. */
  updatedAt: string;
  /**
   * Set when the trace is a replay recorded by the SDK's at.replay: from
   * its root span's agenttrace.replay.source_trace_id and
   * agenttrace.replay.from_span_id attributes. Null otherwise.
   */
  replayOf: ReplayOf | null;
}

/** Keyset position in the newest-first trace list. */
export interface TraceCursor {
  startTime: string;
  traceId: TraceId;
}

/** Which traces GET /v1/traces lists. Null fields do not filter. */
export interface TraceFilter {
  /** Only traces with this status. */
  status: SpanStatus | null;
  /** Only traces whose name contains this text, ignoring case. Never empty. */
  nameContains: string | null;
  /** Only replays of this trace. Absent or null: no filter. */
  replayOf?: TraceId | null;
}

export const NO_TRACE_FILTER: TraceFilter = Object.freeze({
  status: null,
  nameContains: null,
  replayOf: null,
});

/** One page request of the trace list. */
export interface TraceListQuery {
  /** Traces to return at most. */
  limit: number;
  /** Return only traces after this position in newest-first order. */
  after: TraceCursor | null;
  filter: TraceFilter;
}

export interface TracePage {
  traces: TraceSummary[];
  /** Pass back as ?cursor= for the next page; null on the last page. */
  nextCursor: string | null;
}

export interface TraceDetail {
  trace: TraceSummary;
  /** Root spans (no parent), each with its subtree. */
  spans: SpanNode[];
  /** Spans whose parent has not arrived (yet), each with its subtree. */
  orphans: SpanNode[];
}

/** GET /v1/traces/:traceId?payloads=false: the tree without payloads. */
export interface TraceOutline {
  trace: TraceSummary;
  spans: SpanOutlineNode[];
  orphans: SpanOutlineNode[];
}

/** One span of a cassette: a stored span with its usage grouped. */
export interface CassetteSpan {
  spanId: SpanId;
  parentSpanId: SpanId | null;
  name: string;
  kind: SpanKind;
  /** Never null in a cassette: a trace with an unnumbered span is not replayable. */
  sequence: number;
  startTime: string;
  endTime: string;
  status: SpanStatus;
  /** Absent: not recorded. Present, possibly null: recorded. As in StoredSpan. */
  input?: JsonValue;
  output?: JsonValue;
  /** Present exactly when status is "error". */
  error?: SpanError;
  attributes: JsonObject;
  model: string | null;
  provider: string | null;
  usage: { inputTokens: number | null; outputTokens: number | null; costUsd: number | null };
}

/**
 * GET /v1/traces/:traceId/cassette: a recorded trace in the form the SDK
 * replays from, spans ordered by sequence (the order they started in).
 */
export interface Cassette {
  format: "agenttrace.cassette";
  version: 1;
  exportedAt: string;
  trace: {
    traceId: TraceId;
    name: string;
    status: SpanStatus;
    startedAt: string;
    endedAt: string;
    durationMs: number;
    spanCount: number;
  };
  spans: CassetteSpan[];
}

/**
 * What GET /v1/diff reads of a span: no payloads, only the MD5 of each
 * stored payload's text, to tell whether two payloads are equal.
 */
export interface DiffSpan {
  spanId: SpanId;
  parentSpanId: SpanId | null;
  name: string;
  kind: SpanKind;
  status: SpanStatus;
  startTime: string;
  endTime: string;
  durationMs: number;
  sequence: number | null;
  errorType: string | null;
  errorMessage: string | null;
  model: string | null;
  provider: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  costSource: CostSource | null;
  /** MD5 of the stored input; null when input was not recorded. */
  inputHash: string | null;
  /** MD5 of the stored output; null when output was not recorded. */
  outputHash: string | null;
  /** agenttrace.replay.source_span_id: the recorded span a replayed span stands for. */
  replaySourceSpanId: string | null;
  /** agenttrace.replay.mode: cached, live or blocked. */
  replayMode: string | null;
}

/** A trace's summary and its spans, as the diff reads them. */
export interface DiffSource {
  trace: TraceSummary;
  spans: DiffSpan[];
}

/** "replay": head is a replay of base, aligned by the recorded span each replayed span stands for. */
export type DiffRelation = "replay" | "unrelated";

export type DiffState = "same" | "changed" | "added" | "removed" | "cached" | "skipped";

/** What differs between two aligned spans. Durations and usage are deltas, not changes. */
export type DiffChange = "name" | "status" | "error" | "input" | "output" | "model";

/** One side of a diff row: the span without payloads. */
export interface SpanBrief {
  spanId: SpanId;
  parentSpanId: SpanId | null;
  name: string;
  kind: SpanKind;
  status: SpanStatus;
  startTime: string;
  endTime: string;
  durationMs: number;
  sequence: number | null;
  error: { type: string | null; message: string | null } | null;
  model: string | null;
  provider: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  costSource: CostSource | null;
  /** Whether input (output) was recorded: only then is it compared. */
  hasInput: boolean;
  hasOutput: boolean;
  replayMode: string | null;
}

/** Duration and usage. Null when not recorded (on either side, for a delta). */
export interface DiffNumbers {
  durationMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  /** "estimated" when costUsd counts any estimated cost; null when costUsd is. */
  costSource: CostSource | null;
}

export interface DiffRow {
  /** Unique in the diff: "<base span id or ->:<head span id or ->". */
  key: string;
  /** 0 for a root. */
  depth: number;
  base: SpanBrief | null;
  head: SpanBrief | null;
  state: DiffState;
  changes: DiffChange[];
  /** head − base, for rows with both sides. */
  deltas: DiffNumbers;
}

export interface DiffSummary {
  counts: Record<DiffState, number>;
  totals: { base: DiffNumbers; head: DiffNumbers; delta: DiffNumbers };
  /**
   * For a replay: what serving recorded steps saved, from the source's
   * cached spans and the skipped spans under them; a usage field is null
   * when none of them recorded it. Null when unrelated.
   */
  saved: DiffNumbers | null;
  /**
   * The key of the first row, in tree order, that is changed, added or
   * removed and has no such row below it: where the runs first part.
   */
  firstDivergence: string | null;
}

/** GET /v1/diff?base=&head=. */
export interface TraceDiff {
  relation: DiffRelation;
  base: TraceSummary;
  head: TraceSummary;
  summary: DiffSummary;
  /** In tree order (pre-order); rows only in head sit under their head parent. */
  rows: DiffRow[];
}

export class TraceNotFoundError extends NotFoundError {
  constructor(traceId: string) {
    super(`Trace not found: ${traceId}`);
    this.name = "TraceNotFoundError";
  }
}

export class SpanNotFoundError extends NotFoundError {
  constructor(spanId: string) {
    super(`Span not found: ${spanId}`);
    this.name = "SpanNotFoundError";
  }
}
