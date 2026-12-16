import type { Report } from "./report";
import type { Reincarn8Options, Clock, FetchLike } from "./types";

/** Not localhost: that can resolve to ::1 first, and the server listens on IPv4 only by default. */
export const DEFAULT_BASE_URL = "http://127.0.0.1:4000";
export const DEFAULT_MAX_PAYLOAD_BYTES = 1024 * 1024;
export const DEFAULT_MAX_QUEUE_SIZE = 10_000;
export const DEFAULT_MAX_BATCH_SIZE = 200;
/** The server accepts at most 1000 spans per request. */
export const MAX_BATCH_SIZE = 1000;
export const DEFAULT_MAX_BATCH_BYTES = 4 * 1024 * 1024;
export const DEFAULT_FLUSH_INTERVAL_MS = 1000;
/** Room for a truncation marker with a useful preview. */
const MIN_PAYLOAD_BYTES = 1024;

export interface ResolvedConfig {
  enabled: boolean;
  apiKey: string;
  /** baseUrl + /v1/spans. */
  endpoint: string;
  captureContent: boolean;
  maxPayloadBytes: number;
  maxQueueSize: number;
  maxBatchSize: number;
  maxBatchBytes: number;
  flushIntervalMs: number;
  fetch: FetchLike | undefined;
  clock: Clock;
  /**
   * Milliseconds that never go backwards, for durations: a wall-clock
   * adjustment during a span must not make it end before it started.
   * performance.now() with the system clock; an injected clock's own now(),
   * which the Clock contract already requires to be monotonic.
   */
  monotonicNow: () => number;
}

export type Environment = Record<string, string | undefined>;

/** Wall-clock start times, Node timers. */
export function systemClock(): Clock {
  return {
    now: () => Date.now(),
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}

function globalFetch(): FetchLike | undefined {
  if (typeof globalThis.fetch !== "function") {
    return undefined;
  }
  // The body is a string or a Node Buffer, both of which fetch accepts. The
  // cast is for code compiled with the DOM lib, whose BodyInit (TypeScript
  // 5.7+) rejects a Uint8Array that could be backed by a SharedArrayBuffer.
  return (url, init) => globalThis.fetch(url, init as RequestInit);
}

function readInteger(
  value: unknown,
  name: string,
  fallback: number,
  min: number,
  max: number,
  report: Report,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    report("invalid_option", `${name} must be a finite number; using the default, ${fallback}`);
    return fallback;
  }
  const clamped = Math.min(max, Math.max(min, Math.floor(value)));
  if (clamped !== value) {
    report("invalid_option", `${name} must be an integer from ${min} to ${max}; using ${clamped}`);
  }
  return clamped;
}

function readText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Options, then environment variables, then defaults. Never throws: a
 * bad value is reported and replaced by its default, and a configuration
 * that cannot send anything disables the SDK.
 */
export function resolveConfig(
  options: Reincarn8Options,
  env: Environment,
  report: Report,
): ResolvedConfig {
  const injectedClock = options.clock;
  const clock = injectedClock ?? systemClock();
  const monotonicNow =
    injectedClock === undefined ? () => performance.now() : () => injectedClock.now();

  const config: ResolvedConfig = {
    enabled: options.enabled !== false,
    apiKey: readText(options.apiKey) ?? readText(env.REINCARN8_API_KEY) ?? "",
    endpoint: "",
    captureContent: options.captureContent !== false,
    maxPayloadBytes: readInteger(
      options.maxPayloadBytes,
      "maxPayloadBytes",
      DEFAULT_MAX_PAYLOAD_BYTES,
      MIN_PAYLOAD_BYTES,
      Number.MAX_SAFE_INTEGER,
      report,
    ),
    maxQueueSize: readInteger(
      options.maxQueueSize,
      "maxQueueSize",
      DEFAULT_MAX_QUEUE_SIZE,
      1,
      Number.MAX_SAFE_INTEGER,
      report,
    ),
    maxBatchSize: readInteger(
      options.maxBatchSize,
      "maxBatchSize",
      DEFAULT_MAX_BATCH_SIZE,
      1,
      MAX_BATCH_SIZE,
      report,
    ),
    maxBatchBytes: readInteger(
      options.maxBatchBytes,
      "maxBatchBytes",
      DEFAULT_MAX_BATCH_BYTES,
      MIN_PAYLOAD_BYTES,
      Number.MAX_SAFE_INTEGER,
      report,
    ),
    flushIntervalMs: readInteger(
      options.flushIntervalMs,
      "flushIntervalMs",
      DEFAULT_FLUSH_INTERVAL_MS,
      0,
      2_147_483_647,
      report,
    ),
    fetch: options.fetch ?? globalFetch(),
    clock,
    monotonicNow,
  };

  if (!config.enabled) {
    report("disabled", "Reincarn8 is disabled (enabled: false): nothing is recorded");
    return config;
  }
  if (config.apiKey === "") {
    report(
      "disabled",
      "Reincarn8 is disabled: no API key. Pass apiKey or set REINCARN8_API_KEY. Nothing is recorded",
    );
    return { ...config, enabled: false };
  }

  const baseUrl = readText(options.baseUrl) ?? readText(env.REINCARN8_BASE_URL) ?? DEFAULT_BASE_URL;
  let parsed: URL | undefined;
  try {
    parsed = new URL(baseUrl);
  } catch {
    parsed = undefined;
  }
  if (parsed === undefined || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    report("disabled", `Reincarn8 is disabled: baseUrl ${JSON.stringify(baseUrl)} is not an http(s) URL`);
    return { ...config, enabled: false };
  }
  if (config.fetch === undefined) {
    report("disabled", "Reincarn8 is disabled: no global fetch (Node.js 20 or later has one)");
    return { ...config, enabled: false };
  }

  return { ...config, endpoint: `${baseUrl.replace(/\/+$/, "")}/v1/spans` };
}
