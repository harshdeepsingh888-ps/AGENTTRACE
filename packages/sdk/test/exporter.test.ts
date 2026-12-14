import assert from "node:assert/strict";
import test from "node:test";

import {
  createExporter,
  GZIP_THRESHOLD_BYTES,
  MAX_RETRY_DELAY_MS,
  parseRetryAfter,
  type Exporter,
  type ExporterConfig,
} from "../src/exporter";
import type { ExportedSpan, ProblemType } from "../src/types";
import { SDK_VERSION } from "../src/version";
import { FakeClock, settle } from "./helpers/fake-clock";
import { FakeFetch, reply } from "./helpers/fake-fetch";

const ENDPOINT = "http://agenttrace.test/v1/spans";

interface Harness {
  exporter: Exporter;
  clock: FakeClock;
  transport: FakeFetch;
  problems: ProblemType[];
  messages: string[];
  beforeExit: { listener?: () => void; unsubscribed: boolean };
}

function setup(overrides: Partial<ExporterConfig> = {}): Harness {
  const clock = new FakeClock();
  const transport = new FakeFetch();
  const problems: ProblemType[] = [];
  const messages: string[] = [];
  const beforeExit: Harness["beforeExit"] = { unsubscribed: false };
  const exporter = createExporter(
    {
      endpoint: ENDPOINT,
      apiKey: "at_secret",
      maxQueueSize: 10_000,
      maxBatchSize: 200,
      maxBatchBytes: 4 * 1024 * 1024,
      flushIntervalMs: 1000,
      ...overrides,
    },
    {
      fetch: transport.fetch,
      clock,
      report: (type, message) => {
        problems.push(type);
        messages.push(message);
      },
      random: () => 0.5,
      onBeforeExit: (listener) => {
        beforeExit.listener = listener;
        return () => {
          beforeExit.unsubscribed = true;
        };
      },
    },
  );
  return { exporter, clock, transport, problems, messages, beforeExit };
}

let counter = 0;
function span(name = `span-${counter}`, extra: Partial<ExportedSpan> = {}): ExportedSpan {
  counter += 1;
  return {
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    spanId: counter.toString(16).padStart(16, "0"),
    name,
    kind: "function",
    status: "ok",
    startTime: "2026-01-01T00:00:00.000Z",
    endTime: "2026-01-01T00:00:00.000Z",
    sequence: counter,
    ...extra,
  };
}

function names(transport: FakeFetch): string[][] {
  return transport.requests.map((request) => request.spans.map((sent) => sent.name));
}

// ---------------------------------------------------------------------
// Batching
// ---------------------------------------------------------------------

test("a full batch is sent at once; flush() sends the rest", async () => {
  const { exporter, transport } = setup({ maxBatchSize: 3 });

  for (const name of ["a", "b", "c", "d", "e", "f", "g"]) {
    exporter.enqueue(span(name));
  }
  await exporter.flush();

  assert.deepEqual(names(transport), [["a", "b", "c"], ["d", "e", "f"], ["g"]]);
  assert.deepEqual(exporter.stats(), { queuedSpans: 0, exportedSpans: 7, droppedSpans: 0 });
});

test("batches are split so no body is over maxBatchBytes; a larger span goes alone", async () => {
  const { exporter, transport } = setup({ maxBatchBytes: 2048 });

  for (let index = 0; index < 9; index += 1) {
    exporter.enqueue(span(`s${index}`, { input: "x".repeat(500) }));
  }
  exporter.enqueue(span("huge", { input: "y".repeat(5000) }));
  exporter.enqueue(span("after"));
  await exporter.flush();

  for (const request of transport.requests) {
    const bytes = Buffer.byteLength(request.text);
    assert.ok(bytes <= 2048 || request.spans.length === 1, `${bytes} bytes in ${request.spans.length} spans`);
  }
  assert.deepEqual(
    transport.spans.map((sent) => sent.name),
    ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "huge", "after"],
  );
  assert.ok(names(transport).some((batch) => batch.length === 1 && batch[0] === "huge"));
});

test("a span waits at most flushIntervalMs, on an unref'd timer", async () => {
  const { exporter, clock, transport } = setup();

  exporter.enqueue(span("waiting"));
  assert.deepEqual(clock.pendingDelays(), [1000]);
  assert.ok(clock.allUnrefed(), "the flush timer must not keep the process alive");

  await clock.advance(999);
  assert.equal(transport.requests.length, 0);
  await clock.advance(1);
  assert.deepEqual(names(transport), [["waiting"]]);
  assert.deepEqual(clock.pendingDelays(), []);
});

test("requests carry the key, the content type and the User-Agent, with a timeout signal", async () => {
  const { exporter, transport } = setup();

  exporter.enqueue(span("one"));
  await exporter.flush();

  const [request] = transport.requests;
  assert.equal(request?.url, ENDPOINT);
  assert.deepEqual(request?.headers, {
    Authorization: "Bearer at_secret",
    "Content-Type": "application/json",
    "User-Agent": `agenttrace-sdk-js/${SDK_VERSION}`,
  });
  assert.equal(typeof request?.rawBody, "string");
  assert.ok(request?.signal instanceof AbortSignal);
  assert.equal(request?.signal.aborted, false);
});

test("bodies over 16 KiB are gzipped, smaller ones are not", async () => {
  const { exporter, transport } = setup();

  exporter.enqueue(span("small"));
  await exporter.flush();
  exporter.enqueue(span("large", { output: "z".repeat(GZIP_THRESHOLD_BYTES) }));
  await exporter.flush();

  const [small, large] = transport.requests;
  assert.equal(small?.headers["Content-Encoding"], undefined);
  assert.equal(large?.headers["Content-Encoding"], "gzip");
  assert.ok(large?.rawBody instanceof Uint8Array);
  assert.ok((large?.rawBody.length ?? Infinity) < GZIP_THRESHOLD_BYTES / 10);
  assert.equal(large?.spans[0]?.output, "z".repeat(GZIP_THRESHOLD_BYTES));
});

// ---------------------------------------------------------------------
// Retries
// ---------------------------------------------------------------------

test("5xx and network errors are retried with exponential backoff and jitter", async () => {
  const { exporter, clock, transport } = setup();
  transport.thenReply(reply(503), new TypeError("fetch failed"), reply(200));

  exporter.enqueue(span("retried"));
  const flushed = exporter.flush();
  await settle();
  assert.equal(transport.requests.length, 1);
  // Backoff before attempt 2 is 1000 ms halved plus jitter (0.5 here).
  assert.deepEqual(clock.pendingDelays(), [750]);

  await clock.advance(749);
  assert.equal(transport.requests.length, 1);
  await clock.advance(1);
  assert.equal(transport.requests.length, 2);
  assert.deepEqual(clock.pendingDelays(), [1500]);

  await clock.advance(1500);
  await flushed;
  assert.equal(transport.requests.length, 3);
  assert.deepEqual(exporter.stats(), { queuedSpans: 0, exportedSpans: 1, droppedSpans: 0 });
});

test("a timeout is retried like a network error", async () => {
  const { exporter, clock, transport } = setup();
  transport.thenReply(new DOMException("The operation timed out", "TimeoutError"), reply(200));

  exporter.enqueue(span("slow"));
  const flushed = exporter.flush();
  await clock.advance(10_000);
  await flushed;

  assert.equal(transport.requests.length, 2);
  assert.equal(exporter.stats().exportedSpans, 1);
});

test("429 honors Retry-After in seconds or as a date, capped at 30 s", async () => {
  for (const [header, expectedDelay] of [
    ["2", 2000],
    [new Date(Date.UTC(2026, 0, 1, 12, 0, 5)).toUTCString(), 5000],
    ["3600", MAX_RETRY_DELAY_MS],
  ] as const) {
    const { exporter, clock, transport } = setup();
    transport.thenReply(reply(429, "", { "Retry-After": header }), reply(200));

    exporter.enqueue(span());
    const flushed = exporter.flush();
    await settle();
    assert.deepEqual(clock.pendingDelays(), [expectedDelay], header);
    await clock.advance(expectedDelay);
    await flushed;
    assert.equal(transport.requests.length, 2);
  }
});

test("after 3 failed attempts the batch is dropped and reported", async () => {
  const { exporter, clock, transport, problems } = setup();
  transport.fallback = reply(500, "boom");

  exporter.enqueue(span("doomed"));
  exporter.enqueue(span("doomed-too"));
  const flushed = exporter.flush();
  await clock.advance(60_000);
  await flushed;

  assert.equal(transport.requests.length, 3);
  assert.deepEqual(exporter.stats(), { queuedSpans: 0, exportedSpans: 0, droppedSpans: 2 });
  assert.deepEqual(problems, ["export_failed"]);
});

test("400 is not retried: the batch is dropped with the server's message, later spans still go", async () => {
  const { exporter, transport, problems, messages } = setup();
  transport.thenReply(reply(400, '{"error":{"message":"spans[0].name: must be a non-empty string"}}'));

  exporter.enqueue(span("bad"));
  await exporter.flush();
  exporter.enqueue(span("good"));
  await exporter.flush();

  assert.deepEqual(names(transport), [["bad"], ["good"]]);
  assert.deepEqual(problems, ["export_rejected"]);
  assert.match(messages[0] ?? "", /HTTP 400.*must be a non-empty string/);
  assert.deepEqual(exporter.stats(), { queuedSpans: 0, exportedSpans: 1, droppedSpans: 1 });
});

test("401 is not retried: exporting stops for good, reported once", async () => {
  const { exporter, clock, transport, problems } = setup({ maxBatchSize: 2 });
  transport.thenReply(reply(401));

  exporter.enqueue(span("a"));
  exporter.enqueue(span("b"));
  exporter.enqueue(span("c"));
  await exporter.flush();
  exporter.enqueue(span("d"));
  await exporter.flush();
  await clock.advance(5000);

  assert.equal(transport.requests.length, 1);
  assert.deepEqual(problems, ["unauthorized"]);
  assert.deepEqual(exporter.stats(), { queuedSpans: 0, exportedSpans: 0, droppedSpans: 4 });
});

test("413 splits the batch in half until it fits; a single span still too large is dropped", async () => {
  const { exporter, transport, problems } = setup();
  // The server takes at most 2 spans per request, and never the "huge" one.
  transport.fallback = (request) =>
    request.spans.length > 2 || request.spans.some((sent) => sent.name === "huge")
      ? reply(413)
      : reply(200);

  for (const name of ["a", "b", "huge", "c", "d", "e"]) {
    exporter.enqueue(span(name));
  }
  await exporter.flush();

  assert.deepEqual(names(transport), [
    ["a", "b", "huge", "c", "d", "e"],
    ["a", "b", "huge"],
    ["a", "b"],
    ["huge"],
    ["c", "d", "e"],
    ["c", "d"],
    ["e"],
  ]);
  assert.deepEqual(problems, ["span_too_large"]);
  assert.deepEqual(exporter.stats(), { queuedSpans: 0, exportedSpans: 5, droppedSpans: 1 });
});

test("parseRetryAfter reads seconds and HTTP dates and ignores junk", () => {
  const now = Date.UTC(2026, 0, 1);
  assert.equal(parseRetryAfter(null, now), undefined);
  assert.equal(parseRetryAfter(" 3 ", now), 3000);
  assert.equal(parseRetryAfter(new Date(now + 4000).toUTCString(), now), 4000);
  assert.equal(parseRetryAfter(new Date(now - 4000).toUTCString(), now), 0);
  assert.equal(parseRetryAfter("soon", now), undefined);
});

// ---------------------------------------------------------------------
// Queue, shutdown, beforeExit
// ---------------------------------------------------------------------

test("when the queue is full, the oldest queued spans are dropped, each counted, and reported once", async () => {
  const { exporter, transport, problems } = setup({ maxQueueSize: 5 });

  for (let index = 0; index < 8; index += 1) {
    exporter.enqueue(span(`q${index}`));
  }
  assert.deepEqual(exporter.stats(), { queuedSpans: 5, exportedSpans: 0, droppedSpans: 3 });
  assert.deepEqual(problems, ["queue_full"]);

  await exporter.flush();
  assert.deepEqual(exporter.stats(), { queuedSpans: 0, exportedSpans: 5, droppedSpans: 3 });
  assert.deepEqual(
    transport.spans.map((sent) => sent.name),
    ["q3", "q4", "q5", "q6", "q7"],
  );
});

test("queue_full is reported once while the queue keeps filling, and again only after a drain leaves it below its limit", async () => {
  const { exporter, clock, transport, problems } = setup({ maxQueueSize: 5, maxBatchSize: 5 });
  const queueFull = (): number => problems.filter((type) => type === "queue_full").length;
  transport.fallback = reply(503, "down");

  // The server is down. The first 5 spans leave as a batch that keeps
  // failing; the queue fills behind it, and each span after that drops
  // the oldest: 990 drops, one report.
  for (let index = 0; index < 1000; index += 1) {
    exporter.enqueue(span(`a${index}`));
  }
  assert.deepEqual(exporter.stats(), { queuedSpans: 5, exportedSpans: 0, droppedSpans: 990 });
  assert.equal(queueFull(), 1);

  // The batch fails for good (attempts at 0, 750 and 2250 ms) and is
  // dropped. The drain ends with the queue still full, so the next one
  // takes it out at once, and spans overflow behind that batch too: the
  // same episode, not reported again.
  await clock.advance(2250);
  assert.equal(transport.requests.length, 4, "3 attempts of the first batch, the first of the second");
  for (let index = 0; index < 100; index += 1) {
    exporter.enqueue(span(`b${index}`));
  }
  await clock.advance(10_000);
  assert.deepEqual(exporter.stats(), { queuedSpans: 0, exportedSpans: 0, droppedSpans: 990 + 5 + 95 + 5 + 5 });
  assert.equal(queueFull(), 1);

  // The last drain left the queue below its limit: overflowing again is a
  // new episode, reported again.
  for (let index = 0; index < 20; index += 1) {
    exporter.enqueue(span(`c${index}`));
  }
  assert.equal(exporter.stats().droppedSpans, 1100 + 10);
  assert.equal(queueFull(), 2);
  assert.match(problems.join(","), /^queue_full,(export_failed,){3}queue_full$/);
  await clock.advance(10_000);
});

test("at exit, an unreachable server is tried once, and the rest of the queue is dropped", async () => {
  // Batches split by size, so no drain starts before the process exits.
  const { exporter, transport, problems, beforeExit } = setup({ maxBatchSize: 5000, maxBatchBytes: 50_000 });
  transport.fallback = new Error("connect ECONNREFUSED 127.0.0.1:4000");
  for (let index = 0; index < 2500; index += 1) {
    exporter.enqueue(span(`exit${index}`));
  }

  beforeExit.listener?.();
  // The batch is gzipped on the thread pool before it is sent, so wait (in
  // real time) for the outcome rather than for a fixed number of ticks.
  for (let tries = 0; tries < 500 && exporter.stats().droppedSpans < 2500; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await settle();

  // No retry and no backoff: the clock was never advanced.
  assert.equal(transport.requests.length, 1);
  assert.deepEqual(exporter.stats(), { queuedSpans: 0, exportedSpans: 0, droppedSpans: 2500 });
  assert.deepEqual(problems, ["export_failed"]);
});

test("shutdown() flushes, cancels the timer, unsubscribes beforeExit, and drops later spans", async () => {
  const { exporter, clock, transport, beforeExit } = setup();

  exporter.enqueue(span("queued"));
  const first = exporter.shutdown();
  // Ended while the shutdown flush runs: still sent.
  exporter.enqueue(span("straggler"));
  assert.equal(exporter.shutdown(), first);
  await first;

  assert.deepEqual(
    transport.spans.map((sent) => sent.name),
    ["queued", "straggler"],
  );
  assert.equal(beforeExit.unsubscribed, true);
  assert.deepEqual(clock.pendingDelays(), []);

  exporter.enqueue(span("too-late"));
  await exporter.flush();
  assert.equal(transport.spans.length, 2);
  assert.deepEqual(exporter.stats(), { queuedSpans: 0, exportedSpans: 2, droppedSpans: 1 });
});

test("beforeExit sends queued spans once, and does nothing when idle", async () => {
  const { exporter, transport, beforeExit } = setup();

  beforeExit.listener?.();
  await settle();
  assert.equal(transport.requests.length, 0);

  exporter.enqueue(span("pending"));
  beforeExit.listener?.();
  // A second beforeExit while that request is in flight starts nothing.
  beforeExit.listener?.();
  await exporter.flush();
  assert.equal(transport.requests.length, 1);

  beforeExit.listener?.();
  await settle();
  assert.equal(transport.requests.length, 1);
});

test("flush() never rejects, even when fetch throws synchronously", async () => {
  const clock = new FakeClock();
  const exporter = createExporter(
    {
      endpoint: ENDPOINT,
      apiKey: "k",
      maxQueueSize: 10,
      maxBatchSize: 10,
      maxBatchBytes: 1 << 20,
      flushIntervalMs: 1000,
    },
    {
      fetch: () => {
        throw new Error("sync throw");
      },
      clock,
      report: () => {},
      random: () => 0,
      onBeforeExit: () => () => {},
    },
  );

  exporter.enqueue(span());
  const flushed = exporter.flush();
  await clock.advance(10_000);
  await flushed;
  assert.equal(exporter.stats().droppedSpans, 1);
});
