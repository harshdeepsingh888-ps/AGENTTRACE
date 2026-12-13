import type { JsonObject, JsonValue, SpanKind, SpanStatus } from "../types";

/** One recorded span, as GET /v1/traces/:traceId/cassette returns it. */
export interface CassetteSpan {
  spanId: string;
  parentSpanId: string | null;
  name: string;
  kind: SpanKind;
  sequence: number;
  startTime: string;
  endTime: string;
  status: SpanStatus;
  /** Absent: not recorded. Present, possibly null: recorded. */
  input?: JsonValue;
  output?: JsonValue;
  error?: { type?: string; message: string; stack?: string };
  attributes: JsonObject;
  model: string | null;
  provider: string | null;
  usage: { inputTokens: number | null; outputTokens: number | null; costUsd: number | null };
}

/** A recorded trace to replay, as GET /v1/traces/:traceId/cassette returns it. */
export interface Cassette {
  format: "agenttrace.cassette";
  version: 1;
  exportedAt: string;
  trace: {
    traceId: string;
    name: string;
    status: SpanStatus;
    startedAt: string;
    endedAt: string;
    durationMs: number;
    spanCount: number;
  };
  spans: CassetteSpan[];
}

export interface ReplayOptions {
  /** The recorded trace to download from the server. Give this or `cassette`. */
  sourceTraceId?: string;
  /** The recorded trace itself, for replay without a server. Give this or `sourceTraceId`. */
  cassette?: Cassette;
  /**
   * The span to replay from: it and everything after it run live. Left
   * out, the whole run is replayed: every matched llm, tool and retrieval
   * call is served from the recording, agent and function spans run
   * again, and every divergence has region "before".
   */
  fromSpanId?: string;
  /**
   * Tools allowed to run live after the replay point when their input
   * changed: "all", or tool span names. Default: none, so such a call
   * throws ReplayBlockedError instead of repeating a side effect.
   */
  liveTools?: "all" | readonly string[];
  /**
   * What a divergence before the replay point does: "error" (the default)
   * throws ReplayDivergenceError at the call; "live" runs the call live and
   * goes on. Divergences after the replay point never throw.
   */
  onDivergence?: "error" | "live";
}

export type ReplayDivergenceKind =
  /** A call matched a recorded one by kind and name, with another input. */
  | "input_mismatch"
  /** Before the replay point, a call with no recorded counterpart. */
  | "unexpected_call"
  /** The replay's root span has another name than the recorded root. */
  | "name_mismatch"
  /** A second root span (trace) inside the replayed function. */
  | "unexpected_trace"
  /** A recorded call the replay never made. */
  | "missing_call"
  /** The replay ended without reaching the span it was to replay from. */
  | "replay_point_not_reached";

/**
 * Where a divergence happened, against the replay point:
 *
 * - "before": before the replay point started. The run no longer does
 *   what the recording did, so the recording cannot stand in for it.
 * - "point": at the replay point itself: its input changed, or the replay
 *   never reached it.
 * - "after": once the replay point started. Expected: that part of the run
 *   is live, and may well go another way (a retry the recording needed is
 *   no longer made, and is reported as missing_call).
 */
export type ReplayDivergenceRegion = "before" | "point" | "after";

export interface ReplayDivergence {
  kind: ReplayDivergenceKind;
  region: ReplayDivergenceRegion;
  /** The span's name: the call that diverged, or the recorded one that is missing. */
  name: string;
  spanKind: SpanKind;
  /** The span in the replay trace, when there is one. */
  spanId?: string;
  /** The recorded span, when there is one. */
  sourceSpanId?: string;
  message: string;
}

/** How a span of the replay trace was run. */
export type ReplayMode = "cached" | "live" | "blocked";

/** One span of the replay trace, in the order the spans started. */
export interface ReplayStep {
  spanId: string;
  parentSpanId: string | null;
  /** The recorded span it was matched to; null for a call the recording does not have. */
  sourceSpanId: string | null;
  name: string;
  kind: SpanKind;
  /** cached: served from the recording, its function not called. */
  mode: ReplayMode;
  /** Null while the span is still running. */
  status: SpanStatus | null;
  durationMs: number | null;
}

/** What at.record returns. */
export interface RecordResult<T> {
  /** The recorded trace, as GET /v1/traces/:traceId/cassette would return it. */
  cassette: Cassette;
  /** The recorded trace: the first root span fn started. */
  traceId: string;
  /** What fn returned or threw. at.record itself only rejects for setup errors. */
  outcome: { ok: true; value: T } | { ok: false; error: unknown };
}

export interface ReplayResult<T> {
  /** The replay trace: the first root span fn started. All zeros if it started none. */
  traceId: string;
  sourceTraceId: string;
  /** The replay point; null for a full replay (no fromSpanId). */
  fromSpanId: string | null;
  /** What fn returned or threw. at.replay itself only rejects for setup errors. */
  outcome: { ok: true; value: T } | { ok: false; error: unknown };
  /** Whether the replay point started (ran live); null for a full replay. */
  reachedReplayPoint: boolean | null;
  /**
   * False when some call was matched by kind and name alone, its input not
   * compared: content capture is off, or the recorded input was too large
   * to hash when it was recorded.
   */
  inputsVerified: boolean;
  divergences: ReplayDivergence[];
  /** Spans of the replay trace by mode. */
  calls: { cached: number; live: number; blocked: number };
  steps: ReplayStep[];
}

export type ReplaySetupErrorCode =
  | "no_server"
  | "cassette_not_found"
  | "unauthorized"
  | "invalid_cassette"
  | "invalid_options"
  | "span_not_found"
  | "not_replayable"
  | "nested_replay";
