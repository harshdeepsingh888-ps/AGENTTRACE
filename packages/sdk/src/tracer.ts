import { AsyncLocalStorage } from "node:async_hooks";

import {
  DROPPED_ATTRIBUTES_ATTRIBUTE,
  MAX_SPAN_ATTRIBUTES,
  OUTPUT_SOURCE_ATTRIBUTE,
  TRUNCATED_FIELDS_ATTRIBUTE,
} from "./attributes";
import { createExporter, type Exporter } from "./exporter";
import { INVALID_SPAN_ID, INVALID_TRACE_ID, newSpanId, newTraceId, type RandomBytes } from "./ids";
import { resolveConfig, type Environment, type ResolvedConfig } from "./options";
import { fetchCassette, validateCassette, type CassetteFetch } from "./replay/cassette";
import { ReplaySetupError } from "./replay/errors";
import { TraceRecorder } from "./record";
import { readReplayOptions } from "./replay/options";
import { ReplaySession, type SpanReplay } from "./replay/session";
import type { RecordResult, ReplayOptions, ReplayResult } from "./replay/types";
import { createReport, type Report } from "./report";
import {
  clampCostUsd,
  clampLabel,
  clampText,
  clampTokenCount,
  describeError,
  MAX_INT4,
  MAX_LABEL_LENGTH,
  MAX_NAME_LENGTH,
  safeGet,
  safeString,
  serializePayload,
} from "./serialize";
import type {
  AgentTrace,
  AgentTraceOptions,
  AgentTraceStats,
  ExportedSpan,
  JsonObject,
  JsonValue,
  SpanHandle,
  SpanKind,
  SpanOptions,
  Usage,
  WrapOptions,
} from "./types";

const SPAN_KINDS: readonly SpanKind[] = ["agent", "llm", "tool", "retrieval", "function"];
const DEFAULT_SPAN_NAME = "unnamed";

export { TRUNCATED_FIELDS_ATTRIBUTE };

interface TraceState {
  readonly traceId: string;
  /** Sequence of the next span to start in this trace. */
  nextSequence: number;
  /**
   * The wall clock and the monotonic clock read once, when the trace
   * started. Every time in the trace is the anchor plus monotonic time
   * since, so children start and end within their parents even when the
   * two clocks disagree (Date.now() ticks in whole, sometimes coarse,
   * milliseconds, and the wall clock can be stepped).
   */
  readonly wallAnchorMs: number;
  readonly monotonicAnchorMs: number;
  /** Set on the trace an at.replay runs as: every span in it is matched to the recording. */
  readonly replay?: ReplaySession;
  /** Set on the trace an at.record runs as: its spans are collected into a cassette. */
  readonly recorder?: TraceRecorder;
}

export interface SpanContext {
  readonly trace: TraceState;
  readonly span: RecordingSpan;
}

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

export interface StartSpanRequest {
  name: unknown;
  kind: SpanKind;
  /** Wrapped so that an input of `undefined` can still be told from none. */
  input?: { value: unknown };
  attributes?: unknown;
  /** trace() always starts a new trace; span() only without an active span. */
  newTrace: boolean;
  /** SpanOptions.replay / WrapOptions.replay. */
  replay?: "cache" | "rerun";
  /**
   * In a replay, a served or refused call returns a promise rather than a
   * value: set by wrap() for an async function. trace() and span() always
   * return a promise anyway.
   */
  returnsPromise?: boolean;
  /** Whether the caller can serve a recorded result in a replay (run() and the LLM wrappers can). */
  canServe?: boolean;
}

/** Handed to user code when nothing is recorded. */
export const NOOP_SPAN_HANDLE: SpanHandle = Object.freeze({
  traceId: INVALID_TRACE_ID,
  spanId: INVALID_SPAN_ID,
  setAttributes() {},
  setModel() {},
  setUsage() {},
  setOutput() {},
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

/** Own enumerable entries, each read through safeGet. */
function copyEntries(source: unknown, target: Record<string, unknown>): void {
  if (!isRecord(source)) {
    return;
  }
  for (const key of Object.keys(source)) {
    target[key] = safeGet(source, key);
  }
}

function toIsoString(epochMs: number): string {
  return new Date(Math.floor(epochMs)).toISOString();
}

/** A span's name as it is exported: text, cut to the limit, never empty. */
function spanNameText(name: unknown): string {
  const text = typeof name === "string" ? name : safeString(name);
  return text.length > 0 ? clampText(text, MAX_NAME_LENGTH) : DEFAULT_SPAN_NAME;
}

/** An `async function`: wrap() serves such a function's recording as a promise. */
function isAsyncFunction(fn: unknown): boolean {
  return Object.prototype.toString.call(fn) === "[object AsyncFunction]";
}

/**
 * One span between start and end. Everything the user hands over is kept
 * as is and serialized once, at the end.
 */
export class RecordingSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly handle: SpanHandle;
  readonly context: SpanContext;
  /** This span's part in a replay; undefined outside one. */
  replay: SpanReplay | undefined;

  private readonly parentSpanId: string | undefined;
  private readonly name: unknown;
  private readonly kind: SpanKind;
  private readonly sequence: number;
  private readonly startWallMs: number;
  private readonly startMonotonicMs: number;
  private readonly input: { value: unknown } | undefined;
  private output: { value: unknown } | undefined;
  private readonly attributes: Record<string, unknown> = {};
  private readonly sdkAttributes: JsonObject = {};
  private model: unknown;
  private provider: unknown;
  private readonly usage: Record<keyof Usage, unknown> = {
    inputTokens: undefined,
    outputTokens: undefined,
    costUsd: undefined,
  };
  private ended = false;
  /** Whether user code called the handle's setOutput (adapters call setOutput directly). */
  private outputSetByUser = false;
  /** Spans of a replay without a server are matched but not sent. */
  private readonly exported: boolean;
  private readonly recorder: TraceRecorder | undefined;

  constructor(
    private readonly tracer: Tracer,
    request: StartSpanRequest,
    trace: TraceState,
    parent: RecordingSpan | undefined,
  ) {
    this.traceId = trace.traceId;
    this.spanId = newSpanId(tracer.random);
    this.parentSpanId = parent?.spanId;
    this.exported = tracer.recording;
    this.recorder = trace.recorder;
    this.recorder?.started();
    this.replay = undefined;
    this.name = request.name;
    this.kind = request.kind;
    this.sequence = Math.min(trace.nextSequence, MAX_INT4);
    trace.nextSequence += 1;
    this.startMonotonicMs = tracer.config.monotonicNow();
    this.startWallMs = trace.wallAnchorMs + (this.startMonotonicMs - trace.monotonicAnchorMs);
    this.input = request.input;
    copyEntries(request.attributes, this.attributes);
    this.context = { trace, span: this };

    const guard = (method: string, action: () => void) => {
      if (this.ended) {
        tracer.report(
          "span_already_ended",
          `span.${method}() was called after the span ended; the call was ignored`,
        );
        return;
      }
      try {
        action();
      } catch (error) {
        tracer.report("internal", `span.${method}() failed`, error);
      }
    };

    this.handle = Object.freeze({
      traceId: this.traceId,
      spanId: this.spanId,
      setAttributes: (attributes: Record<string, unknown>) =>
        guard("setAttributes", () => copyEntries(attributes, this.attributes)),
      setModel: (model: string, provider?: string) =>
        guard("setModel", () => this.setModel(model, provider)),
      setUsage: (usage: Usage) => guard("setUsage", () => this.setUsage(usage)),
      setOutput: (output: unknown) =>
        guard("setOutput", () => {
          this.setOutput(output);
          this.outputSetByUser = true;
        }),
    });
  }

  get isEnded(): boolean {
    return this.ended;
  }

  setModel(model: unknown, provider?: unknown): void {
    if (typeof model === "string") {
      this.model = model;
    }
    if (typeof provider === "string") {
      this.provider = provider;
    }
  }

  setUsage(usage: unknown): void {
    if (!isRecord(usage)) {
      return;
    }
    for (const key of ["inputTokens", "outputTokens", "costUsd"] as const) {
      if (hasOwn(usage, key)) {
        const value = safeGet(usage, key);
        if (value !== undefined) {
          this.usage[key] = value;
        }
      }
    }
  }

  setOutput(output: unknown): void {
    this.output = { value: output };
  }

  /**
   * For attributes the SDK records itself (agenttrace.*, gen_ai.*). Their
   * values can still come from a provider's response, so they are cleaned
   * like labels.
   */
  setSdkAttribute(key: string, value: JsonValue): void {
    this.sdkAttributes[key] = cleanSdkValue(value);
  }

  /** Ends the span once; later calls do nothing. Never throws. */
  end(outcome: Outcome): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    let exported: ExportedSpan | undefined;
    try {
      const durationMs = Math.max(0, this.tracer.config.monotonicNow() - this.startMonotonicMs);
      this.replay?.session.onSpanEnd(this.replay, outcome.ok ? "ok" : "error", durationMs);
      if (this.exported || this.recorder !== undefined) {
        exported = this.toExportedSpan(outcome, this.startWallMs + durationMs);
      }
      if (this.exported && exported !== undefined) {
        this.tracer.exporter?.enqueue(exported);
      }
    } catch (error) {
      this.tracer.report("internal", "Could not record a span; it was dropped", error);
    } finally {
      this.recorder?.ended(exported);
    }
  }

  private toExportedSpan(outcome: Outcome, endWallMs: number): ExportedSpan {
    const { captureContent, maxPayloadBytes } = this.tracer.config;

    const span: ExportedSpan = {
      traceId: this.traceId,
      spanId: this.spanId,
      name: spanNameText(this.name),
      kind: this.kind,
      status: outcome.ok ? "ok" : "error",
      startTime: toIsoString(this.startWallMs),
      endTime: toIsoString(endWallMs),
      sequence: this.sequence,
    };
    if (this.parentSpanId !== undefined) {
      span.parentSpanId = this.parentSpanId;
    }

    const truncatedFields: string[] = [];
    if (captureContent) {
      const output = this.output ?? (outcome.ok ? { value: outcome.value } : undefined);
      for (const [field, recorded] of [
        ["input", this.input],
        ["output", output],
      ] as const) {
        if (recorded === undefined) {
          continue;
        }
        const payload = serializePayload(recorded.value, maxPayloadBytes);
        if (payload !== undefined) {
          span[field] = payload.value;
          if (payload.truncated) {
            truncatedFields.push(field);
          }
        }
      }
    }

    if (!outcome.ok) {
      span.error = describeError(outcome.error);
    }

    const model = clampLabel(this.model);
    if (model !== undefined) {
      span.model = model;
    }
    const provider = clampLabel(this.provider);
    if (provider !== undefined) {
      span.provider = provider;
    }
    const inputTokens = clampTokenCount(this.usage.inputTokens);
    if (inputTokens !== undefined) {
      span.inputTokens = inputTokens;
    }
    const outputTokens = clampTokenCount(this.usage.outputTokens);
    if (outputTokens !== undefined) {
      span.outputTokens = outputTokens;
    }
    const costUsd = clampCostUsd(this.usage.costUsd);
    if (costUsd !== undefined) {
      span.costUsd = costUsd;
    }

    let attributes: JsonObject = {};
    if (Object.keys(this.attributes).length > 0) {
      const payload = serializePayload(this.attributes, maxPayloadBytes);
      if (payload !== undefined && isRecord(payload.value)) {
        attributes = payload.value as JsonObject;
        if (payload.truncated) {
          truncatedFields.push("attributes");
        }
      }
    }
    const entries = Object.entries(attributes);
    const dropped = entries.length - MAX_SPAN_ATTRIBUTES;
    if (dropped > 0) {
      attributes = Object.fromEntries(entries.slice(0, MAX_SPAN_ATTRIBUTES));
    }
    Object.assign(attributes, this.sdkAttributes);
    if (dropped > 0) {
      attributes[DROPPED_ATTRIBUTES_ATTRIBUTE] = dropped;
    }
    if (captureContent && this.outputSetByUser) {
      attributes[OUTPUT_SOURCE_ATTRIBUTE] = "set_output";
    }
    if (truncatedFields.length > 0) {
      attributes[TRUNCATED_FIELDS_ATTRIBUTE] = truncatedFields;
    }
    if (Object.keys(attributes).length > 0) {
      span.attributes = attributes;
    }

    return span;
  }
}

/**
 * A storable copy of the value: strings sanitized and cut to MAX_LABEL_LENGTH,
 * and numbers JSON cannot hold turned into null.
 */
function cleanSdkValue(value: JsonValue): JsonValue {
  if (typeof value === "string") {
    return clampText(value, MAX_LABEL_LENGTH);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map(cleanSdkValue);
  }
  if (value !== null && typeof value === "object") {
    const clean: JsonObject = {};
    for (const [key, item] of Object.entries(value)) {
      clean[clampText(key, MAX_LABEL_LENGTH)] = cleanSdkValue(item);
    }
    return clean;
  }
  return value;
}

/** The part of an AgentTrace the LLM wrappers build on. */
export class Tracer {
  readonly storage = new AsyncLocalStorage<SpanContext>();
  /** False when disabled, and from shutdown() on. */
  recording: boolean;
  /**
   * at.replay calls in progress. While it is 0, replay costs every span one
   * comparison; the replay scope below is read only when it is not.
   */
  activeReplays = 0;
  /** The at.replay whose function is running, until its root span claims it. */
  private readonly replayScope = new AsyncLocalStorage<ReplaySession>();
  /** at.record calls in progress, until every span of their trace ended. */
  private activeRecordings = 0;
  /** The at.record whose function is running, until its root span claims it. */
  private readonly recordScope = new AsyncLocalStorage<TraceRecorder>();

  constructor(
    readonly config: ResolvedConfig,
    readonly report: Report,
    readonly exporter: Exporter | undefined,
    readonly random: RandomBytes | undefined,
    private readonly cassetteFetch?: CassetteFetch,
  ) {
    this.recording = config.enabled && exporter !== undefined;
  }

  /** Whether spans are made at all: recording, or inside at.replay or at.record. */
  get active(): boolean {
    return this.recording || this.activeReplays > 0 || this.activeRecordings > 0;
  }

  get captureContent(): boolean {
    return this.config.captureContent;
  }

  /**
   * A new span, or undefined if nothing is recorded. In a replay, spans are
   * made even when nothing is sent, so they can be matched to the
   * recording. Never throws.
   */
  startSpan(request: StartSpanRequest): RecordingSpan | undefined {
    if (!this.active) {
      return undefined;
    }
    try {
      const parent = request.newTrace ? undefined : this.storage.getStore();
      if (parent !== undefined) {
        return this.recording || parent.trace.replay !== undefined || parent.trace.recorder !== undefined
          ? this.createSpan(request, parent.trace, parent.span)
          : undefined;
      }

      const traceId = newTraceId(this.random);
      let replay = this.activeReplays > 0 ? this.replayScope.getStore() : undefined;
      if (replay !== undefined && !replay.claimRoot(spanNameText(request.name), traceId)) {
        replay = undefined; // A second trace in the replay: recorded as a normal one.
      }
      let recorder = this.activeRecordings > 0 ? this.recordScope.getStore() : undefined;
      if (recorder !== undefined && !recorder.claim(traceId)) {
        recorder = undefined; // A second trace in the recording: recorded as a normal one.
      }
      if (replay === undefined && recorder === undefined && !this.recording) {
        return undefined;
      }
      const trace: TraceState = {
        traceId,
        nextSequence: 0,
        wallAnchorMs: this.config.clock.now(),
        monotonicAnchorMs: this.config.monotonicNow(),
        replay,
        recorder,
      };
      return this.createSpan(request, trace, undefined);
    } catch (error) {
      this.report("internal", "Could not start a span; the function runs untraced", error);
      return undefined;
    }
  }

  private createSpan(request: StartSpanRequest, trace: TraceState, parent: RecordingSpan | undefined): RecordingSpan {
    const span = new RecordingSpan(this, request, trace, parent);
    if (trace.replay !== undefined) {
      span.replay = trace.replay.attach(
        span.spanId,
        parent?.spanId,
        {
          name: spanNameText(request.name),
          kind: request.kind,
          input: request.input,
          replay: request.replay,
          canServe: request.canServe === true,
        },
        parent?.replay,
        span,
      );
    }
    return span;
  }

  /**
   * Runs fn inside a new span and returns exactly what fn returns: the
   * same value, the same promise object (never a wrapper), the same thrown
   * error. A promise is observed with then() and the span ends when it
   * settles. This and the LLM wrappers are the only places that call user
   * functions, and the two places replay hooks into: in a replay, a call
   * may be served from the recording, or refused, without calling fn.
   */
  run<T>(request: StartSpanRequest, fn: (span: SpanHandle) => T): T {
    const span = this.startSpan(request);
    if (span === undefined) {
      return fn(NOOP_SPAN_HANDLE);
    }
    const replay = span.replay;
    if (replay !== undefined && replay.action !== "run") {
      return this.settleWithoutRunning(span, replay, request.returnsPromise === true) as T;
    }

    let result: T;
    try {
      result = this.storage.run(span.context, fn, span.handle);
    } catch (error) {
      span.end({ ok: false, error });
      throw error;
    }

    this.endWhenSettled(span, result);
    return result;
  }

  /** Ends `span` now, or when `result` settles if it is a thenable. */
  endWhenSettled(span: RecordingSpan, result: unknown): void {
    let then: unknown;
    if ((typeof result === "object" && result !== null) || typeof result === "function") {
      then = safeGet(result, "then");
    }
    if (typeof then !== "function") {
      span.end({ ok: true, value: result });
      return;
    }

    try {
      // Our handlers never throw, so the promise then() returns always
      // fulfills: observing adds no unhandled rejection.
      Reflect.apply(then, result, [
        (value: unknown) => span.end({ ok: true, value }),
        (error: unknown) => span.end({ ok: false, error }),
      ]);
    } catch (error) {
      this.report("internal", "Could not observe a returned promise; its span has no output", error);
      span.end({ ok: true, value: undefined });
    }
  }

  /**
   * Ends a replayed span whose function is not called, and returns what the
   * call returns instead: the recorded result (served), or the recorded or
   * replay error, thrown or as a rejected promise.
   */
  settleWithoutRunning(span: RecordingSpan, replay: SpanReplay, returnsPromise: boolean): unknown {
    let outcome: { ok: true; value: unknown } | { ok: false; error: unknown };
    if (replay.action === "serve" && replay.source !== undefined) {
      const { model, provider } = replay.source.span;
      span.setModel(model ?? undefined, provider ?? undefined);
      outcome = replay.session.servedOutcome(replay.source);
    } else {
      outcome = { ok: false, error: replay.error ?? new Error("agenttrace: replay refused this call") };
    }
    span.end(outcome);
    if (outcome.ok) {
      return returnsPromise ? Promise.resolve(outcome.value) : outcome.value;
    }
    if (returnsPromise) {
      return Promise.reject(outcome.error);
    }
    throw outcome.error;
  }

  /** This tracer's span active in the current async context, if any. */
  activeSpan(): RecordingSpan | undefined {
    return this.storage.getStore()?.span;
  }

  /** The server to download cassettes from, if the SDK can reach one. */
  private server(): { baseUrl: string; apiKey: string } | undefined {
    const { enabled, endpoint, apiKey } = this.config;
    return enabled && endpoint !== "" ? { baseUrl: endpoint.replace(/\/v1\/spans$/, ""), apiKey } : undefined;
  }

  /** Whether at.replay or at.record is running in this async context. */
  private nested(): boolean {
    const trace = this.storage.getStore()?.trace;
    return (
      this.replayScope.getStore() !== undefined ||
      this.recordScope.getStore() !== undefined ||
      trace?.replay !== undefined ||
      trace?.recorder !== undefined
    );
  }

  /** at.record: see AgentTrace.record. Rejects only with ReplaySetupError. */
  async record<T>(fn: unknown): Promise<RecordResult<Awaited<T>>> {
    if (typeof fn !== "function") {
      throw new ReplaySetupError("invalid_options", "at.record: the argument must be the function to record");
    }
    if (this.nested()) {
      throw new ReplaySetupError("nested_replay", "at.record cannot run inside at.replay or another at.record");
    }
    const recorder = new TraceRecorder();
    const run = fn as () => T | Promise<T>;
    let outcome: RecordResult<Awaited<T>>["outcome"];
    this.activeRecordings += 1;
    try {
      try {
        // Outside any span of the caller's: the first span fn starts is the
        // recorded trace's root.
        outcome = { ok: true, value: await this.storage.exit(() => this.recordScope.run(recorder, run)) };
      } catch (error) {
        outcome = { ok: false, error };
      }
      // A span can outlive fn (a stream read later): the cassette waits for it.
      await recorder.idle();
    } finally {
      this.activeRecordings -= 1;
    }
    const cassette = recorder.cassette(new Date(this.config.clock.now()));
    if (cassette === undefined || recorder.traceId === undefined) {
      throw new ReplaySetupError("invalid_cassette", "at.record: the function started no trace, so there is nothing to record");
    }
    return { cassette, traceId: recorder.traceId, outcome };
  }

  /**
   * at.replay: see AgentTrace.replay. Rejects only with ReplaySetupError,
   * before fn runs. With a recorder (cassetteTest), the replay trace is also
   * collected, as at.record collects one.
   */
  async replay<T>(options: unknown, fn: unknown, recorder?: TraceRecorder): Promise<ReplayResult<Awaited<T>>> {
    if (this.nested()) {
      throw new ReplaySetupError("nested_replay", "at.replay cannot run inside another replay or at.record");
    }
    const settings = readReplayOptions(options, fn);
    const cassette =
      settings.sourceTraceId === undefined
        ? validateCassette(settings.cassette)
        : await fetchCassette(this.server(), settings.sourceTraceId, this.cassetteFetch);
    const session = new ReplaySession(cassette, settings.fromSpanId, {
      liveTools: settings.liveTools,
      onDivergence: settings.onDivergence,
      captureContent: this.config.captureContent,
    });

    const fnToRun = fn as () => T | Promise<T>;
    const run = recorder === undefined ? fnToRun : () => this.recordScope.run(recorder, fnToRun);
    let outcome: ReplayResult<Awaited<T>>["outcome"];
    this.activeReplays += 1;
    if (recorder !== undefined) {
      this.activeRecordings += 1;
    }
    try {
      // Outside any span of the caller's: the first span fn starts is the
      // replay's root, even when at.replay is called inside a trace.
      outcome = { ok: true, value: await this.storage.exit(() => this.replayScope.run(session, run)) };
    } catch (error) {
      outcome = { ok: false, error };
    } finally {
      this.activeReplays -= 1;
    }
    if (recorder !== undefined) {
      try {
        await recorder.idle();
      } finally {
        this.activeRecordings -= 1;
      }
    }
    return session.finish(outcome, INVALID_TRACE_ID);
  }
}

function readSpanOptions(raw: unknown): SpanOptions {
  return isRecord(raw) ? raw : {};
}

function readKind(raw: unknown, fallback: SpanKind): SpanKind {
  return SPAN_KINDS.find((kind) => kind === raw) ?? fallback;
}

function readReplayChoice(raw: unknown): "cache" | "rerun" | undefined {
  return raw === "cache" || raw === "rerun" ? raw : undefined;
}

/** (name, fn) or (name, options, fn). */
function splitArguments(
  optionsOrFn: unknown,
  maybeFn: unknown,
): { options: SpanOptions; fn: unknown } {
  return typeof optionsOrFn === "function"
    ? { options: {}, fn: optionsOrFn }
    : { options: readSpanOptions(optionsOrFn), fn: maybeFn };
}

const internals = new WeakMap<AgentTrace, Tracer>();
let defaultTracer: Tracer | undefined;

/** The Tracer behind an AgentTrace, for the LLM wrappers. */
export function tracerOf(agentTrace: AgentTrace): Tracer | undefined {
  return internals.get(agentTrace);
}

/** The most recently created AgentTrace's Tracer: the wrappers' default. */
export function getDefaultTracer(): Tracer | undefined {
  return defaultTracer;
}

/** Test seams that are not part of the public options. */
export interface TracerDeps {
  env?: Environment;
  random?: RandomBytes;
  /** Backoff jitter in [0, 1). */
  jitter?: () => number;
  onBeforeExit?: (listener: () => void) => () => void;
  /** Replaces the monotonic clock, to test it apart from the wall clock. */
  monotonicNow?: () => number;
  /** Downloads cassettes for at.replay; defaults to the global fetch. */
  fetchCassette?: CassetteFetch;
}

function buildTracer(options: AgentTraceOptions, deps: TracerDeps): Tracer {
  const report = createReport(options.logger);
  const env = deps.env ?? (typeof process === "undefined" ? {} : process.env);
  const resolved = resolveConfig(options, env, report);
  const config =
    deps.monotonicNow === undefined ? resolved : { ...resolved, monotonicNow: deps.monotonicNow };

  let exporter: Exporter | undefined;
  if (config.enabled && config.fetch !== undefined) {
    exporter = createExporter(config, {
      fetch: config.fetch,
      clock: config.clock,
      report,
      random: deps.jitter,
      onBeforeExit: deps.onBeforeExit,
    });
  }
  return new Tracer(config, report, exporter, deps.random, deps.fetchCassette);
}

/** createAgentTrace with test seams; the public one passes none. */
export function createAgentTraceWith(options: AgentTraceOptions, deps: TracerDeps): AgentTrace {
  let tracer: Tracer;
  try {
    tracer = buildTracer(isRecord(options) ? options : {}, deps);
  } catch (error) {
    // Unreachable in practice; if it happens, run user code untraced.
    const report = createReport(undefined);
    report("internal", "AgentTrace could not start and records nothing", error);
    tracer = buildTracer({ enabled: false, logger: () => {} }, deps);
  }

  const traceOrSpan = (newTrace: boolean, defaultKind: SpanKind) =>
    function (name: string, optionsOrFn: unknown, maybeFn?: unknown): Promise<unknown> {
      const { options, fn } = splitArguments(optionsOrFn, maybeFn);
      if (typeof fn !== "function") {
        return Promise.reject(
          new TypeError(`agenttrace: ${newTrace ? "trace" : "span"}() needs a function to run`),
        );
      }
      const request: StartSpanRequest = {
        name,
        kind: readKind(options.kind, defaultKind),
        attributes: options.attributes,
        newTrace,
        replay: readReplayChoice(options.replay),
        canServe: true,
      };
      if (hasOwn(options, "input")) {
        request.input = { value: options.input };
      }
      // A synchronous throw becomes a rejection; a returned promise is
      // adopted, so the caller sees its value or the same error.
      return new Promise((resolve) => {
        resolve(tracer.run(request, fn as (span: SpanHandle) => unknown));
      });
    };

  const agentTrace: AgentTrace = {
    trace: traceOrSpan(true, "agent") as AgentTrace["trace"],
    span: traceOrSpan(false, "function") as AgentTrace["span"],

    wrap<A extends unknown[], R>(fn: (...args: A) => R, options?: WrapOptions) {
      if (typeof fn !== "function") {
        return fn;
      }
      const wrapOptions: WrapOptions = isRecord(options) ? options : {};
      const name = wrapOptions.name ?? (fn.name || "anonymous");
      const kind = readKind(wrapOptions.kind, "function");
      const replay = readReplayChoice(wrapOptions.replay);
      const returnsPromise = isAsyncFunction(fn);

      const wrapped = function (this: unknown, ...args: A): R {
        return tracer.run(
          {
            name,
            kind,
            input: { value: args },
            attributes: wrapOptions.attributes,
            newTrace: false,
            replay,
            returnsPromise,
            canServe: true,
          },
          () => Reflect.apply(fn, this, args) as R,
        );
      };
      try {
        Object.defineProperty(wrapped, "name", { value: fn.name, configurable: true });
        Object.defineProperty(wrapped, "length", { value: fn.length, configurable: true });
      } catch {
        // Cosmetic only.
      }
      return wrapped;
    },

    flush() {
      return tracer.exporter?.flush() ?? Promise.resolve();
    },

    shutdown() {
      tracer.recording = false;
      return tracer.exporter?.shutdown() ?? Promise.resolve();
    },

    stats(): AgentTraceStats {
      return tracer.exporter?.stats() ?? { queuedSpans: 0, exportedSpans: 0, droppedSpans: 0 };
    },

    replay<T>(options: ReplayOptions, fn: () => T | Promise<T>): Promise<ReplayResult<Awaited<T>>> {
      return tracer.replay<T>(options, fn);
    },

    record<T>(fn: () => T | Promise<T>): Promise<RecordResult<Awaited<T>>> {
      return tracer.record<T>(fn);
    },
  };

  internals.set(agentTrace, tracer);
  defaultTracer = tracer;
  return agentTrace;
}

/**
 * Creates the SDK. Never throws: without an API key, or with
 * `enabled: false`, it warns once and every method does nothing beyond
 * running the functions it is given.
 */
export function createAgentTrace(options: AgentTraceOptions = {}): AgentTrace {
  return createAgentTraceWith(options, {});
}
