import type { RecordResult, ReplayOptions, ReplayResult } from "./replay/types";

/** Kinds the AgentTrace server accepts. */
export type SpanKind = "agent" | "llm" | "tool" | "retrieval" | "function";

export type SpanStatus = "ok" | "error";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/** Options shared by trace(), span() and wrap(). */
export interface SpanOptions {
  /** Defaults to "agent" for trace() and "function" for span() and wrap(). */
  kind?: SpanKind;
  /** What the step received. Any value; it is serialized when the span ends. */
  input?: unknown;
  /** Extra key/value data, ideally with OpenTelemetry attribute names. */
  attributes?: Record<string, unknown>;
  /**
   * What at.replay does with this span before the replay point: "cache"
   * serves the recorded result without calling fn, "rerun" calls fn again.
   * By default llm, tool and retrieval spans are served and agent and
   * function spans run again. Outside a replay it does nothing.
   */
  replay?: "cache" | "rerun";
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

/**
 * The span passed to the function given to trace() and span(). Every
 * method is safe to call at any time: none throws, and calls after the
 * span ended are ignored.
 */
export interface SpanHandle {
  /** 32 lowercase hex characters; all zeros when the SDK is disabled. */
  readonly traceId: string;
  /** 16 lowercase hex characters; all zeros when the SDK is disabled. */
  readonly spanId: string;
  /** Merged into the span's attributes; later calls win per key. */
  setAttributes(attributes: Record<string, unknown>): void;
  setModel(model: string, provider?: string): void;
  /** Merged into the recorded usage; later calls win per field. */
  setUsage(usage: Usage): void;
  /** Recorded as the output instead of the function's return value. */
  setOutput(output: unknown): void;
}

/** Something that went wrong inside the SDK. It never reaches user code. */
export interface AgentTraceProblem {
  type: ProblemType;
  message: string;
  error?: unknown;
}

export type ProblemType =
  | "disabled"
  | "invalid_option"
  | "internal"
  | "span_already_ended"
  | "queue_full"
  | "export_rejected"
  | "unauthorized"
  | "span_too_large"
  | "export_failed";

/**
 * Receives every problem, except that a full queue is reported once each
 * time it fills, not once per dropped span (stats().droppedSpans counts
 * those). The default writes each problem type once to console.warn, so a
 * failure on every span does not flood the logs.
 */
export type AgentTraceLogger = (problem: AgentTraceProblem) => void;

/** Minimal fetch: the global fetch fits, and so does a test double. */
export type FetchLike = (
  url: string,
  init: {
    method: "POST";
    headers: Record<string, string>;
    body: Uint8Array | string;
    signal: AbortSignal;
  },
) => Promise<FetchResponseLike>;

export interface FetchResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

/** A timer handle; Node's Timeout has unref(), a test clock's need not. */
export type TimerHandle = { unref?: () => unknown } | number | object;

/**
 * Time source and timers. now() is epoch milliseconds and must not go
 * backwards, so a span never ends before it started.
 */
export interface Clock {
  now(): number;
  setTimeout(callback: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

export interface AgentTraceOptions {
  /** Defaults to the AGENTTRACE_API_KEY environment variable. */
  apiKey?: string;
  /** Defaults to AGENTTRACE_BASE_URL, then http://localhost:4000. */
  baseUrl?: string;
  /** false turns the SDK into a no-op. Default true. */
  enabled?: boolean;
  /** false records no input or output, only structure, timing and usage. Default true. */
  captureContent?: boolean;
  /** Largest serialized input, output or attributes per span, in UTF-8 bytes. Default 1 MiB. */
  maxPayloadBytes?: number;
  /** Spans waiting to be sent; beyond this, new spans are dropped and counted. Default 10,000. */
  maxQueueSize?: number;
  /** Spans per request, at most 1000 (the server's limit). Default 200. */
  maxBatchSize?: number;
  /** Uncompressed request body size; larger batches are split. Default 4 MiB. */
  maxBatchBytes?: number;
  /** How long a span waits before it is sent. Default 1000 ms. */
  flushIntervalMs?: number;
  logger?: AgentTraceLogger;
  /** For tests and custom transports. Defaults to the global fetch. */
  fetch?: FetchLike;
  /** For tests. Defaults to performance.now() timing and Node timers. */
  clock?: Clock;
}

export interface AgentTraceStats {
  /** Spans waiting to be sent. */
  queuedSpans: number;
  /** Spans the server accepted. */
  exportedSpans: number;
  /** Spans given up on: queue full, rejected by the server, or retries exhausted. */
  droppedSpans: number;
}

export interface WrapOptions {
  /** Defaults to the function's name. */
  name?: string;
  kind?: SpanKind;
  attributes?: Record<string, unknown>;
  /** As SpanOptions.replay. A served async function returns a promise of the recorded value. */
  replay?: "cache" | "rerun";
}

export interface AgentTrace {
  /** Runs fn as the root span of a new trace. */
  trace<T>(name: string, fn: (span: SpanHandle) => T): Promise<Awaited<T>>;
  trace<T>(name: string, options: SpanOptions, fn: (span: SpanHandle) => T): Promise<Awaited<T>>;
  /** Runs fn as a child of the active span, or as a new trace if there is none. */
  span<T>(name: string, fn: (span: SpanHandle) => T): Promise<Awaited<T>>;
  span<T>(name: string, options: SpanOptions, fn: (span: SpanHandle) => T): Promise<Awaited<T>>;
  /**
   * A traced version of fn: each call is a span with the arguments as its
   * input and the return value as its output. It returns exactly what fn
   * returns, synchronously if fn is synchronous.
   */
  wrap<A extends unknown[], R>(fn: (...args: A) => R, options?: WrapOptions): (...args: A) => R;
  /** Sends every span ended so far. Never rejects. */
  flush(): Promise<void>;
  /** Flushes, then stops: later spans run but are not recorded. Never rejects. */
  shutdown(): Promise<void>;
  stats(): AgentTraceStats;
  /**
   * Runs fn again with the recorded trace standing in for every step before
   * `fromSpanId`: those llm, tool and retrieval calls return their recorded
   * results without running. The span and everything after it run live, and
   * the run is recorded as a new trace linked to the source. Without
   * `fromSpanId`, the whole run is replayed. Resolves with what fn did and
   * how the replay went; rejects only with ReplaySetupError, before fn
   * runs. See docs/REPLAY.md.
   */
  replay<T>(options: ReplayOptions, fn: () => T | Promise<T>): Promise<ReplayResult<Awaited<T>>>;
  /**
   * Runs fn live and returns the first trace it started as a cassette,
   * the one the server would return for it, once every span of that trace
   * has ended. Needs no API key or server: the trace is also sent when the
   * AgentTrace has one. Rejects only with ReplaySetupError: inside at.replay
   * or another at.record, or when fn started no trace. See docs/TESTING.md.
   */
  record<T>(fn: () => T | Promise<T>): Promise<RecordResult<Awaited<T>>>;
}

/** A span in the shape POST /v1/spans takes. */
export interface ExportedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: SpanKind;
  status: SpanStatus;
  startTime: string;
  endTime: string;
  sequence: number;
  input?: JsonValue;
  output?: JsonValue;
  error?: { type?: string; message: string; stack?: string };
  model?: string;
  provider?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  attributes?: JsonObject;
}
