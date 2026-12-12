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
