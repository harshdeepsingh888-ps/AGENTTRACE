/**
 * The query API's wire types, as docs/INGESTION_API.md defines them.
 * Kept here rather than imported from the server so the web bundle has no
 * build-time link to server code.
 */

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

export const SPAN_KINDS = ["agent", "llm", "tool", "retrieval", "function"] as const;
export type SpanKind = (typeof SPAN_KINDS)[number];
export type SpanStatus = "ok" | "error";

export interface SpanError {
  type?: string;
  message: string;
  stack?: string;
}

/**
 * Where a cost came from: sent with the span ("reported"), or worked out by
 * the server from the model's list prices ("estimated"). A total that
 * counts any estimate is "estimated". Servers from before cost estimates
 * leave the field out: read that as reported.
 */
export type CostSource = "reported" | "estimated";

/** GET /v1/pricing: whether the server estimates costs, and from which prices. */
export interface PricingInfo {
  estimating: boolean;
  /** When the built-in list prices were checked, YYYY-MM-DD. */
  tableDate: string;
  /** The date of the server's own prices file (AGENTTRACE_PRICES_FILE), if it has one. */
  overridesTableDate: string | null;
}

/** Where a replay came from: the trace it replays and the span it replayed from. */
export interface ReplayOf {
  traceId: string;
  spanId: string;
}

export interface TraceSummary {
  traceId: string;
  name: string | null;
  rootSpanId: string | null;
  status: SpanStatus;
  startTime: string;
  endTime: string;
  durationMs: number;
  spanCount: number;
  errorCount: number;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  costSource?: CostSource | null;
  /** Spans of kind "llm". Absent from a server before these counts. */
  llmSpanCount?: number;
  /** LLM calls with token counts and no cost, which costUsd leaves out. */
  unpricedLlmSpanCount?: number;
  /** The most common costNote among those; null when none has one. */
  unpricedCostNote?: string | null;
  updatedAt: string;
  /** Set when the trace is a replay recorded by the SDK's at.replay. */
  replayOf: ReplayOf | null;
}

export interface TracePage {
  traces: TraceSummary[];
  nextCursor: string | null;
}

/** The fields every span has, with or without payloads. */
export interface SpanBase {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  kind: SpanKind;
  status: SpanStatus;
  startTime: string;
  endTime: string;
  sequence: number | null;
  error: SpanError | null;
  model: string | null;
  provider: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  costSource?: CostSource | null;
  /**
   * Why an LLM span with token counts has no estimate: one of COST_NOTES,
   * or a code a newer server added. Absent from a server before cost notes.
   */
  costNote?: string | null;
  durationMs: number;
}

/** A span from GET /v1/traces/:traceId?payloads=false. */
export interface SpanOutlineNode extends SpanBase {
  hasInput: boolean;
  hasOutput: boolean;
  payloadBytes: number;
  /**
   * The span's agenttrace.replay.mode attribute: "cached", "live" or
   * "blocked" in a replay, any other value as its JSON text, null without
   * one. Absent from a server before it.
   */
  replayMode?: string | null;
  children: SpanOutlineNode[];
}

export interface TraceOutline {
  trace: TraceSummary;
  spans: SpanOutlineNode[];
  orphans: SpanOutlineNode[];
}

/**
 * A span from GET /v1/traces/:traceId/spans/:spanId. `input` and `output`
 * are absent when not recorded; check them with `in`, not truthiness.
 */
export interface SpanDetail extends SpanBase {
  input?: JsonValue;
  output?: JsonValue;
  attributes: JsonObject;
}

export interface ListTracesParams {
  limit?: number;
  cursor?: string | null;
  status?: SpanStatus | null;
  q?: string | null;
  /** Only replays of this trace. */
  replayOf?: string | null;
}

// GET /v1/diff?base=&head=

export type DiffRelation = "replay" | "unrelated";
export type DiffState = "same" | "changed" | "added" | "removed" | "cached" | "skipped";
export type DiffChange = "name" | "status" | "error" | "input" | "output" | "model";

/** One side of a diff row: a span without payloads. */
export interface SpanBrief {
  spanId: string;
  parentSpanId: string | null;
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
  costSource?: CostSource | null;
  hasInput: boolean;
  hasOutput: boolean;
  replayMode: string | null;
}

export interface DiffNumbers {
  durationMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  costSource?: CostSource | null;
}

export interface DiffRow {
  key: string;
  depth: number;
  base: SpanBrief | null;
  head: SpanBrief | null;
  state: DiffState;
  changes: DiffChange[];
  deltas: DiffNumbers;
}

export interface TraceDiff {
  relation: DiffRelation;
  base: TraceSummary;
  head: TraceSummary;
  summary: {
    counts: Record<DiffState, number>;
    totals: { base: DiffNumbers; head: DiffNumbers; delta: DiffNumbers };
    saved: DiffNumbers | null;
    firstDivergence: string | null;
  };
  rows: DiffRow[];
}
