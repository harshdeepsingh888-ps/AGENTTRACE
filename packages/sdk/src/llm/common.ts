import { safeGet } from "../serialize";
import { getDefaultTracer, tracerOf, type RecordingSpan, type Tracer } from "../tracer";
import type { AgentTrace } from "../types";

/** Set on an abandoned stream's span: the consumer stopped before the end. */
export const STREAM_INCOMPLETE_ATTRIBUTE = "agenttrace.stream.incomplete";

/**
 * Marks a method this SDK wrapped. Symbol.for, so an ESM and a CJS copy
 * of the SDK loaded side by side still see each other's mark.
 */
const WRAPPED_MARK = Symbol.for("agenttrace.llm.wrapped");

export interface LlmWrapperOptions {
  /**
   * The AgentTrace that records the calls. Defaults to the most recently
   * created one, looked up at call time, so wrapping before
   * createAgentTrace() is fine.
   */
  agentTrace?: AgentTrace;
}

/** Collects a streamed response chunk by chunk. */
export interface StreamAccumulator {
  add(chunk: unknown): void;
  /** Records what was collected (output, model, usage) on the span. */
  finish(span: RecordingSpan): void;
}

/** What differs between providers. */
export interface LlmAdapter {
  provider: string;
  recordResponse(span: RecordingSpan, response: unknown): void;
  createStreamAccumulator(): StreamAccumulator;
}

type Method = (...args: unknown[]) => unknown;
type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = safeGet(record, key);
  return typeof value === "string" ? value : undefined;
}

export function readNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = safeGet(record, key);
  return typeof value === "number" ? value : undefined;
}

function resolveTracer(options: LlmWrapperOptions | undefined): Tracer | undefined {
  const agentTrace = options?.agentTrace;
  // tracerOf() of something that is not an AgentTrace is undefined: untraced.
  return agentTrace === undefined ? getDefaultTracer() : tracerOf(agentTrace);
}

/**
 * The request parameters as the span's input: the first argument, minus
 * values that are not request data (an AbortSignal). The second argument
 * holds transport options (headers, timeouts) and is never recorded.
 */
function requestInput(params: Record<string, unknown>): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  for (const key of Object.keys(params)) {
    const value = safeGet(params, key);
    if (typeof AbortSignal !== "undefined" && value instanceof AbortSignal) {
      continue;
    }
    input[key] = value;
  }
  return input;
}

/**
 * Wraps the iterator of a streamed response: chunks pass through as they
 * are, and the span ends when the stream finishes, fails, or is abandoned
 * (return() is called, as `break` in a for await loop does).
 */
function instrumentIterator(
  iterator: AsyncIterator<unknown>,
  accumulator: StreamAccumulator,
  span: RecordingSpan,
  tracer: Tracer,
): AsyncIterableIterator<unknown> {
  let finished = false;
  const finish = (outcome: Outcome, incomplete: boolean) => {
    if (finished) {
      return;
    }
    finished = true;
    try {
      accumulator.finish(span);
      if (incomplete) {
        span.setSdkAttribute(STREAM_INCOMPLETE_ATTRIBUTE, true);
      }
    } catch (error) {
      tracer.report("internal", "Could not read a streamed LLM response", error);
    }
    span.end(outcome.ok ? { ok: true, value: undefined } : outcome);
  };

  return {
    async next(...args: [] | [unknown]) {
      try {
        const result = await iterator.next(...args);
        if (result.done === true) {
          finish({ ok: true, value: undefined }, false);
        } else {
          try {
            accumulator.add(result.value);
          } catch (error) {
            tracer.report("internal", "Could not read a streamed LLM chunk", error);
          }
        }
        return result;
      } catch (error) {
        finish({ ok: false, error }, false);
        throw error;
      }
    },
    async return(value?: unknown) {
      finish({ ok: true, value: undefined }, true);
      return typeof iterator.return === "function"
        ? iterator.return(value)
        : { done: true as const, value };
    },
    async throw(error?: unknown) {
      finish({ ok: false, error }, false);
      if (typeof iterator.throw === "function") {
        return iterator.throw(error);
      }
      throw error;
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

/**
 * Makes iterating `stream` feed the span, by replacing its
 * Symbol.asyncIterator on the instance itself, so the object the caller
 * gets is still the provider's Stream (instanceof, .controller and all).
 * False if the stream cannot be instrumented.
 */
function instrumentStream(
  stream: object,
  accumulator: StreamAccumulator,
  span: RecordingSpan,
  tracer: Tracer,
): boolean {
  const original = safeGet(stream, Symbol.asyncIterator);
  if (typeof original !== "function") {
    return false;
  }
  let instrumented = false;
  Object.defineProperty(stream, Symbol.asyncIterator, {
    configurable: true,
    writable: true,
    value: function (this: unknown) {
      const iterator = Reflect.apply(original, this, []) as AsyncIterator<unknown>;
      if (instrumented) {
        return iterator;
      }
      instrumented = true;
      return instrumentIterator(iterator, accumulator, span, tracer);
    },
  });
  return true;
}

/** Records a settled response; a stream's span stays open until it is consumed. */
function onResponse(
  adapter: LlmAdapter,
  tracer: Tracer,
  span: RecordingSpan,
  streamed: boolean,
  value: unknown,
): void {
  try {
    if (streamed && typeof value === "object" && value !== null) {
      if (instrumentStream(value, adapter.createStreamAccumulator(), span, tracer)) {
        return;
      }
    }
    adapter.recordResponse(span, value);
  } catch (error) {
    tracer.report("internal", "Could not read an LLM response", error);
  }
  span.end({ ok: true, value: undefined });
}

/**
 * One LLM call as an "llm" span. Returns exactly what the original method
 * returns: the provider's own promise object (an APIPromise keeps
 * .withResponse() and its other methods), observed through then(), never
 * replaced. Together with Tracer.run, the one place that invokes LLM calls.
 */
export function traceLlmCall(
  adapter: LlmAdapter,
  original: Method,
  thisArg: unknown,
  args: unknown[],
  options: LlmWrapperOptions | undefined,
): unknown {
  const tracer = resolveTracer(options);
  if (tracer === undefined || !tracer.recording) {
    return Reflect.apply(original, thisArg, args);
  }

  const params = isRecord(args[0]) ? args[0] : undefined;
  const requestModel = params === undefined ? undefined : readString(params, "model");
  const streamed = params !== undefined && safeGet(params, "stream") === true;

  let span: RecordingSpan | undefined;
  try {
    span = tracer.startSpan({
      name: requestModel === undefined || requestModel === "" ? "chat" : `chat ${requestModel}`,
      kind: "llm",
      ...(params === undefined ? {} : { input: { value: requestInput(params) } }),
      newTrace: false,
    });
    span?.setModel(requestModel, adapter.provider);
  } catch (error) {
    tracer.report("internal", "Could not start an LLM span; the call runs untraced", error);
    span = undefined;
  }
  if (span === undefined) {
    return Reflect.apply(original, thisArg, args);
  }

  const active = span;
  let result: unknown;
  try {
    result = tracer.storage.run(active.context, () => Reflect.apply(original, thisArg, args));
  } catch (error) {
    active.end({ ok: false, error });
    throw error;
  }

  let then: unknown;
  if ((typeof result === "object" && result !== null) || typeof result === "function") {
    then = safeGet(result, "then");
  }
  if (typeof then !== "function") {
    onResponse(adapter, tracer, active, streamed, result);
    return result;
  }
  try {
    // Registered before the caller can await, so a stream is instrumented
    // before the caller first iterates it.
    Reflect.apply(then, result, [
      (value: unknown) => onResponse(adapter, tracer, active, streamed, value),
      (error: unknown) => active.end({ ok: false, error }),
    ]);
  } catch (error) {
    tracer.report("internal", "Could not observe an LLM call's promise", error);
    active.end({ ok: true, value: undefined });
  }
  return result;
}

/**
 * Replaces `resource[method]` on the instance with a traced version.
 * Wrapping twice does nothing; a missing method is left alone.
 */
export function patchMethod(
  resource: unknown,
  method: string,
  adapter: LlmAdapter,
  options: LlmWrapperOptions | undefined,
): void {
  if (typeof resource !== "object" || resource === null) {
    return;
  }
  const original = safeGet(resource, method);
  if (typeof original !== "function" || safeGet(original, WRAPPED_MARK) === true) {
    return;
  }

  const traced = function (this: unknown, ...args: unknown[]): unknown {
    return traceLlmCall(adapter, original as Method, this, args, options);
  };
  Object.defineProperty(traced, WRAPPED_MARK, { value: true });
  Object.defineProperty(traced, "name", { value: original.name, configurable: true });
  Object.defineProperty(resource, method, {
    configurable: true,
    writable: true,
    enumerable: false,
    value: traced,
  });
}
