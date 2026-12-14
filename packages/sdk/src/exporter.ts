import { gzip as gzipCallback } from "node:zlib";
import { promisify } from "node:util";

import type { Report } from "./report";
import type {
  AgentTraceStats,
  Clock,
  ExportedSpan,
  FetchLike,
  FetchResponseLike,
  TimerHandle,
} from "./types";
import { USER_AGENT } from "./version";

/** Bodies larger than this are gzipped; smaller ones are not worth it. */
export const GZIP_THRESHOLD_BYTES = 16 * 1024;
export const REQUEST_TIMEOUT_MS = 10_000;
/** Attempts per batch, the first included. */
export const MAX_ATTEMPTS = 3;
/** Backoff before the second attempt; it doubles for each one after. */
export const BASE_RETRY_DELAY_MS = 1000;
/** Upper bound on any wait, Retry-After included, so shutdown() ends. */
export const MAX_RETRY_DELAY_MS = 30_000;

const BODY_PREFIX = '{"spans":[';
const BODY_SUFFIX = "]}";
const EMPTY_BODY_BYTES = BODY_PREFIX.length + BODY_SUFFIX.length;

export interface ExporterConfig {
  endpoint: string;
  apiKey: string;
  maxQueueSize: number;
  maxBatchSize: number;
  maxBatchBytes: number;
  flushIntervalMs: number;
}

export interface ExporterDeps {
  fetch: FetchLike;
  clock: Clock;
  report: Report;
  /** In [0, 1), for backoff jitter. */
  random?: () => number;
  gzip?: (data: Uint8Array) => Promise<Uint8Array>;
  /**
   * Subscribes to process "beforeExit"; returns the unsubscribe. A
   * parameter so tests do not touch the real process.
   */
  onBeforeExit?: (listener: () => void) => () => void;
}

export interface Exporter {
  enqueue(span: ExportedSpan): void;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  stats(): AgentTraceStats;
}

interface QueuedSpan {
  json: string;
  bytes: number;
}

type SendOutcome =
  | { kind: "ok" }
  | { kind: "unauthorized" }
  | { kind: "too_large" }
  | { kind: "rejected"; status: number; body: string }
  | { kind: "failed"; problem: string };

const defaultGzip = promisify(gzipCallback);

function processBeforeExit(listener: () => void): () => void {
  process.on("beforeExit", listener);
  return () => {
    process.off("beforeExit", listener);
  };
}

/** Milliseconds to wait from a Retry-After header, or undefined. */
export function parseRetryAfter(value: string | null, nowMs: number): number | undefined {
  if (value === null) {
    return undefined;
  }
  const text = value.trim();
  if (/^\d+$/.test(text)) {
    return Math.min(Number(text) * 1000, MAX_RETRY_DELAY_MS);
  }
  const date = Date.parse(text);
  if (Number.isNaN(date)) {
    return undefined;
  }
  return Math.min(Math.max(0, date - nowMs), MAX_RETRY_DELAY_MS);
}

async function readBody(response: FetchResponseLike): Promise<string> {
  try {
    // Read even when unused: an unread body holds on to the connection.
    return await response.text();
  } catch {
    return "";
  }
}

function readHeader(response: FetchResponseLike, name: string): string | null {
  try {
    return response.headers.get(name);
  } catch {
    return null;
  }
}

function describeFailure(error: unknown): string {
  if (error instanceof Error) {
    return error.name === "TimeoutError"
      ? `no response within ${REQUEST_TIMEOUT_MS} ms`
      : `${error.name}: ${error.message}`;
  }
  return "network error";
}

/**
 * Sends ended spans to POST /v1/spans in the background: a bounded queue,
 * flushed when a batch fills or after flushIntervalMs, one request at a
 * time. Nothing here throws into the caller; every failure is reported.
 */
export function createExporter(config: ExporterConfig, deps: ExporterDeps): Exporter {
  const { clock, report } = deps;
  const random = deps.random ?? Math.random;
  const gzip = deps.gzip ?? defaultGzip;

  const queue: QueuedSpan[] = [];
  let exported = 0;
  let dropped = 0;
  let timer: TimerHandle | undefined;
  let draining: Promise<void> | undefined;
  /** Set on a 401: the key is wrong, so nothing more is sent. */
  let unauthorized = false;
  /** Set once shutdown() has flushed: later spans are dropped. */
  let closed = false;
  let closing = false;
  let shutdownPromise: Promise<void> | undefined;
  /**
   * Set when the process is about to exit with spans queued. Each batch is
   * then tried once, and a server that cannot be reached gets the rest of
   * the queue dropped: retrying would hold the process open for seconds
   * per batch.
   */
  let exiting = false;
  /** Ends the current retry wait early, if a drain is waiting to retry. */
  let wakeSleep: (() => void) | undefined;
  /**
   * Set when a full queue drops a span and reports queue_full; cleared when
   * a drain ends with the queue below maxQueueSize. Each time the queue
   * fills is reported once, to every logger, not once per dropped span.
   */
  let queueFullReported = false;

  const unsubscribeBeforeExit = (deps.onBeforeExit ?? processBeforeExit)(() => {
    if (unauthorized) {
      return;
    }
    // A drain waiting to retry does not keep the process alive (its timer
    // is unref'd), so beforeExit fires: retry now, once, and give up after.
    if (wakeSleep !== undefined) {
      exiting = true;
      wakeSleep();
      return;
    }
    // beforeExit fires again once this flush's request finishes, so only
    // start one when there is something to send and nothing in flight.
    if (queue.length > 0 && draining === undefined) {
      exiting = true;
      void startDrain();
    }
  });

  function clearTimer(): void {
    if (timer !== undefined) {
      clock.clearTimeout(timer);
      timer = undefined;
    }
  }

  function armTimer(): void {
    if (timer !== undefined || draining !== undefined || closing || closed) {
      return;
    }
    timer = clock.setTimeout(() => {
      timer = undefined;
      void startDrain();
    }, config.flushIntervalMs);
    // The flush timer alone must not keep the process alive.
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      timer.unref?.();
    }
  }

  function drop(count: number): void {
    dropped += count;
  }

  /** The next batch: up to `maxCount` spans and maxBatchBytes of body. */
  function takeBatch(maxCount: number): QueuedSpan[] {
    let bytes = EMPTY_BODY_BYTES;
    let count = 0;
    while (count < maxCount && count < queue.length) {
      const next = queue[count];
      if (next === undefined) {
        break;
      }
      const added = next.bytes + (count > 0 ? 1 : 0);
      // A span bigger than maxBatchBytes still goes, alone.
      if (count > 0 && bytes + added > config.maxBatchBytes) {
        break;
      }
      bytes += added;
      count += 1;
    }
    return queue.splice(0, count);
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = (): void => {
        wakeSleep = undefined;
        resolve();
      };
      const handle = clock.setTimeout(wake, ms);
      wakeSleep = () => {
        clock.clearTimeout(handle);
        wake();
      };
      // During shutdown() the process waits for the retry. Otherwise the wait
      // alone must not keep it alive: at exit, beforeExit wakes it instead.
      if (!closing && typeof handle === "object" && handle !== null && "unref" in handle) {
        handle.unref?.();
      }
    });
  }

  function backoffMs(attempt: number): number {
    const exponential = BASE_RETRY_DELAY_MS * 2 ** (attempt - 1);
    // Half fixed, half random: spread out retries from many processes
    // without ever retrying immediately.
    return Math.min(MAX_RETRY_DELAY_MS, exponential / 2 + random() * (exponential / 2));
  }

  async function send(batch: readonly QueuedSpan[]): Promise<SendOutcome> {
    const text = BODY_PREFIX + batch.map((span) => span.json).join(",") + BODY_SUFFIX;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
    };

    let body: Uint8Array | string = text;
    if (Buffer.byteLength(text, "utf8") > GZIP_THRESHOLD_BYTES) {
      body = await gzip(Buffer.from(text, "utf8"));
      headers["Content-Encoding"] = "gzip";
    }

    for (let attempt = 1; ; attempt += 1) {
      let retryAfterMs: number | undefined;
      let problem: string;

      try {
        const response = await deps.fetch(config.endpoint, {
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        const responseBody = await readBody(response);
        const { status } = response;

        if (status >= 200 && status < 300) {
          return { kind: "ok" };
        }
        if (status === 401) {
          return { kind: "unauthorized" };
        }
        if (status === 413) {
          return { kind: "too_large" };
        }
        if (status !== 408 && status !== 429 && status < 500) {
          return { kind: "rejected", status, body: responseBody };
        }
        retryAfterMs = parseRetryAfter(readHeader(response, "retry-after"), clock.now());
        problem = `HTTP ${status}`;
      } catch (error) {
        problem = describeFailure(error);
      }

      if (attempt >= (exiting ? 1 : MAX_ATTEMPTS)) {
        return { kind: "failed", problem };
      }
      await sleep(retryAfterMs ?? backoffMs(attempt));
    }
  }

  async function exportBatch(batch: QueuedSpan[]): Promise<void> {
    if (unauthorized) {
      drop(batch.length);
      return;
    }

    const outcome = await send(batch);
    switch (outcome.kind) {
      case "ok":
        exported += batch.length;
        return;
      case "too_large": {
        if (batch.length > 1) {
          const middle = Math.ceil(batch.length / 2);
          await exportBatch(batch.slice(0, middle));
          await exportBatch(batch.slice(middle));
          return;
        }
        drop(1);
        report(
          "span_too_large",
          `The server rejected a span as too large (413) and it was dropped; ` +
            `lower maxPayloadBytes (now limiting each input, output and attributes)`,
        );
        return;
      }
      case "unauthorized":
        unauthorized = true;
        clearTimer();
        drop(batch.length + queue.length);
        queue.length = 0;
        report(
          "unauthorized",
          "The server rejected the API key (401). AgentTrace stops sending spans; " +
            "check AGENTTRACE_API_KEY",
        );
        return;
      case "rejected":
        drop(batch.length);
        report(
          "export_rejected",
          `The server rejected a batch of ${batch.length} span(s) with HTTP ${outcome.status}; ` +
            `they were dropped: ${outcome.body.slice(0, 2000)}`,
        );
        return;
      case "failed":
        if (exiting) {
          const count = batch.length + queue.length;
          drop(count);
          queue.length = 0;
          report(
            "export_failed",
            `Could not send spans to ${config.endpoint} as the process exited (${outcome.problem}); ` +
              `the ${count} span(s) still queued were dropped`,
          );
          return;
        }
        drop(batch.length);
        report(
          "export_failed",
          `Could not send ${batch.length} span(s) to ${config.endpoint} after ` +
            `${MAX_ATTEMPTS} attempts (${outcome.problem}); they were dropped`,
        );
        return;
    }
  }

  /** Sends the spans queued when it starts; later ones wait for the next. */
  async function drain(): Promise<void> {
    let remaining = queue.length;
    while (remaining > 0 && queue.length > 0 && !unauthorized) {
      const batch = takeBatch(Math.min(remaining, config.maxBatchSize));
      remaining -= batch.length;
      await exportBatch(batch);
    }
  }

  function startDrain(): Promise<void> {
    if (draining === undefined) {
      clearTimer();
      draining = drain()
        .catch((error: unknown) => {
          report("internal", "Unexpected error while sending spans", error);
        })
        .finally(() => {
          draining = undefined;
          if (queue.length < config.maxQueueSize) {
            // Caught up: the next time the queue fills is a new episode.
            queueFullReported = false;
          }
          if (queue.length >= config.maxBatchSize && !closing) {
            void startDrain();
          } else if (queue.length > 0) {
            armTimer();
          }
        });
    }
    return draining;
  }

  async function flush(): Promise<void> {
    try {
      // Let a drain in progress finish, then send what is left: spans may
      // have been queued after that drain took its snapshot.
      while (draining !== undefined) {
        await draining;
      }
      if (queue.length > 0 && !unauthorized) {
        await startDrain();
      }
    } catch (error) {
      report("internal", "Unexpected error while flushing spans", error);
    }
  }

  return {
    enqueue(span) {
      if (unauthorized || closed) {
        drop(1);
        return;
      }
      let json: string;
      try {
        json = JSON.stringify(span);
      } catch (error) {
        drop(1);
        report("internal", "Could not encode a span", error);
        return;
      }
      if (queue.length >= config.maxQueueSize) {
        // The newest spans are the likeliest to matter (the run that just
        // failed), so the oldest queued one makes room.
        queue.shift();
        drop(1);
        if (!queueFullReported) {
          queueFullReported = true;
          report(
            "queue_full",
            `The span queue is full (${config.maxQueueSize} spans): the oldest queued spans ` +
              "are dropped to make room until it drains. stats().droppedSpans counts them",
          );
        }
      }
      queue.push({ json, bytes: Buffer.byteLength(json, "utf8") });

      if (closing) {
        return;
      }
      if (queue.length >= config.maxBatchSize) {
        void startDrain();
      } else {
        armTimer();
      }
    },

    flush,

    shutdown() {
      if (shutdownPromise === undefined) {
        closing = true;
        clearTimer();
        shutdownPromise = (async () => {
          await flush();
          // Spans that ended while that flush ran: one more pass, then close.
          closed = true;
          await flush();
          unsubscribeBeforeExit();
        })().catch((error: unknown) => {
          report("internal", "Unexpected error while shutting down", error);
        });
      }
      return shutdownPromise;
    },

    stats() {
      return { queuedSpans: queue.length, exportedSpans: exported, droppedSpans: dropped };
    },
  };
}
