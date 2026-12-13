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
  /** When a new span last arrived. Retries of stored spans do not change it. */
  updatedAt: string;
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
}

export const NO_TRACE_FILTER: TraceFilter = Object.freeze({ status: null, nameContains: null });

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
