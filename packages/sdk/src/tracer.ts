import { AsyncLocalStorage } from "node:async_hooks";

import { createExporter, type Exporter } from "./exporter";
import { INVALID_SPAN_ID, INVALID_TRACE_ID, newSpanId, newTraceId, type RandomBytes } from "./ids";
import { resolveConfig, type Environment, type ResolvedConfig } from "./options";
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

/** Attribute listing the payload fields replaced by a truncation marker. */
export const TRUNCATED_FIELDS_ATTRIBUTE = "agenttrace.truncated_fields";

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
}

interface SpanContext {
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

/**
 * One span between start and end. Everything the user hands over is kept
 * as is and serialized once, at the end.
 */
export class RecordingSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly handle: SpanHandle;
  readonly context: SpanContext;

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

  constructor(
    private readonly tracer: Tracer,
    request: StartSpanRequest,
    trace: TraceState,
    parent: RecordingSpan | undefined,
  ) {
    this.traceId = trace.traceId;
    this.spanId = newSpanId(tracer.random);
    this.parentSpanId = parent?.spanId;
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
      setOutput: (output: unknown) => guard("setOutput", () => this.setOutput(output)),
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
    try {
      const durationMs = Math.max(0, this.tracer.config.monotonicNow() - this.startMonotonicMs);
      this.tracer.exporter?.enqueue(this.toExportedSpan(outcome, this.startWallMs + durationMs));
    } catch (error) {
      this.tracer.report("internal", "Could not record a span; it was dropped", error);
    }
  }

  private toExportedSpan(outcome: Outcome, endWallMs: number): ExportedSpan {
    const { captureContent, maxPayloadBytes } = this.tracer.config;
    const nameText = typeof this.name === "string" ? this.name : safeString(this.name);

    const span: ExportedSpan = {
      traceId: this.traceId,
      spanId: this.spanId,
      name: nameText.length > 0 ? clampText(nameText, MAX_NAME_LENGTH) : DEFAULT_SPAN_NAME,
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
    Object.assign(attributes, this.sdkAttributes);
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

  constructor(
    readonly config: ResolvedConfig,
    readonly report: Report,
    readonly exporter: Exporter | undefined,
    readonly random: RandomBytes | undefined,
  ) {
    this.recording = config.enabled && exporter !== undefined;
  }

  get captureContent(): boolean {
    return this.config.captureContent;
  }

  /** A new span, or undefined if nothing is recorded. Never throws. */
  startSpan(request: StartSpanRequest): RecordingSpan | undefined {
    if (!this.recording) {
      return undefined;
    }
    try {
      const parent = request.newTrace ? undefined : this.storage.getStore();
      const trace = parent?.trace ?? {
        traceId: newTraceId(this.random),
        nextSequence: 0,
        wallAnchorMs: this.config.clock.now(),
        monotonicAnchorMs: this.config.monotonicNow(),
      };
      return new RecordingSpan(this, request, trace, parent?.span);
    } catch (error) {
      this.report("internal", "Could not start a span; the function runs untraced", error);
      return undefined;
    }
  }

  /**
   * Runs fn inside a new span and returns exactly what fn returns: the
   * same value, the same promise object (never a wrapper), the same thrown
   * error. A promise is observed with then() and the span ends when it
   * settles. This and the LLM wrappers are the only places that call user
   * functions, which is what replay will hook into.
   */
  run<T>(request: StartSpanRequest, fn: (span: SpanHandle) => T): T {
    const span = this.startSpan(request);
    if (span === undefined) {
      return fn(NOOP_SPAN_HANDLE);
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

  /** This tracer's span active in the current async context, if any. */
  activeSpan(): RecordingSpan | undefined {
    return this.storage.getStore()?.span;
  }
}

function readSpanOptions(raw: unknown): SpanOptions {
  return isRecord(raw) ? raw : {};
}

function readKind(raw: unknown, fallback: SpanKind): SpanKind {
  return SPAN_KINDS.find((kind) => kind === raw) ?? fallback;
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
  return new Tracer(config, report, exporter, deps.random);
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

      const wrapped = function (this: unknown, ...args: A): R {
        return tracer.run(
          { name, kind, input: { value: args }, attributes: wrapOptions.attributes, newTrace: false },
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
