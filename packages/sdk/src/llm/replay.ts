import { safeGet } from "../serialize";
import type { JsonObject } from "../types";

/**
 * A recorded LLM call, to rebuild the provider's response from. `output`
 * is a copy of the recorded output: the rebuilt response may hold it.
 */
export interface RecordedLlmCall {
  spanId: string;
  output: unknown;
  model: string | null;
  startTime: string;
  attributes: JsonObject;
  usage: { inputTokens: number | null; outputTokens: number | null };
}

const RESPONSE_ID_ATTRIBUTE = "gen_ai.response.id";
const FINISH_REASONS_ATTRIBUTE = "gen_ai.response.finish_reasons";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The response id the call recorded, or one made from its span id. */
export function recordedId(call: RecordedLlmCall, prefix: string): string {
  const id = call.attributes[RESPONSE_ID_ATTRIBUTE];
  return typeof id === "string" ? id : `${prefix}${call.spanId}`;
}

export function recordedFinishReasons(call: RecordedLlmCall): string[] {
  const reasons = call.attributes[FINISH_REASONS_ATTRIBUTE];
  return Array.isArray(reasons) ? reasons.filter((reason): reason is string => typeof reason === "string") : [];
}

/** The model the response named, else the request's. */
export function recordedModel(call: RecordedLlmCall, params: Record<string, unknown> | undefined): string {
  const requested = params === undefined ? undefined : safeGet(params, "model");
  return call.model ?? (typeof requested === "string" ? requested : "unknown");
}

/** When the call started, in Unix seconds, as `created` fields are. */
export function createdSeconds(call: RecordedLlmCall): number {
  const ms = Date.parse(call.startTime);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

export function recordedNumber(call: RecordedLlmCall, key: string): number | undefined {
  const value = call.attributes[key];
  return typeof value === "number" ? value : undefined;
}

export function recordedString(call: RecordedLlmCall, key: string): string | undefined {
  const value = call.attributes[key];
  return typeof value === "string" ? value : undefined;
}

const NO_HTTP =
  "agenttrace: this call was served from a replay recording and has no HTTP response, so asResponse() is not available";

/**
 * What a served call returns in place of the client's APIPromise: a
 * promise of the rebuilt response, with a minimal withResponse() (the
 * client's own stream helpers call it), whose `response` is null.
 * asResponse() rejects. A rejection is handled here, so a caller that
 * only reads withResponse() leaves no unhandled rejection behind.
 */
export function servedApiPromise(settled: Promise<unknown>): Promise<unknown> {
  settled.catch(() => {});
  Object.defineProperties(settled, {
    withResponse: {
      value: () => settled.then((data) => ({ data, response: null, request_id: null })),
      configurable: true,
      writable: true,
    },
    asResponse: {
      value: () => Promise.reject(new Error(NO_HTTP)),
      configurable: true,
      writable: true,
    },
  });
  return settled;
}

function unavailable(method: string): Error {
  return new Error(`agenttrace: a stream served from a replay recording has no ${method}; read it with for await`);
}

/**
 * A stream of recorded events in place of the client's Stream: read once
 * with for await. It has the `controller` the client's stream helpers
 * abort it with, and stops early when the request's signal aborts.
 * tee() and toReadableStream() throw.
 */
export function replayStream(events: readonly unknown[], transport: unknown): object {
  const controller = new AbortController();
  const signal = isRecord(transport) ? safeGet(transport, "signal") : undefined;
  if (typeof AbortSignal !== "undefined" && signal instanceof AbortSignal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", () => controller.abort(), { once: true });
    }
  }
  let iterated = false;
  async function* read(): AsyncGenerator<unknown, void, undefined> {
    for (const event of events) {
      if (controller.signal.aborted) {
        return;
      }
      yield event;
    }
  }
  return {
    controller,
    [Symbol.asyncIterator](): AsyncIterator<unknown> {
      if (iterated) {
        throw new Error("Cannot iterate over a consumed stream");
      }
      iterated = true;
      return read();
    },
    tee(): never {
      throw unavailable("tee()");
    },
    toReadableStream(): never {
      throw unavailable("toReadableStream()");
    },
  };
}
