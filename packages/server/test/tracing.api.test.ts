import assert from "node:assert/strict";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";

import { createApp, type V1Deps } from "../src/app";
import { DEFAULT_INGEST_MAX_BODY_BYTES } from "../src/config/limits";
import { generateApiKey } from "../src/modules/auth/api-keys";
import { findProjectIdByApiKey } from "../src/modules/auth/api-keys.service";
import { encodeCursor } from "../src/modules/tracing/cursor";
import {
  getCassette,
  getDiff,
  getSpan,
  getTraceDetail,
  getTraceOutline,
  ingestSpans,
  listTraces,
} from "../src/modules/tracing/tracing.service";
import {
  createInMemoryTracingRepository,
  type InMemoryTracingRepository,
} from "./helpers/in-memory-tracing-repository";

// ---------------------------------------------------------------------
// Harness: the real app, auth middleware, validation and tracing service
// over real HTTP, with only the repositories swapped for in-memory ones.
// ---------------------------------------------------------------------

const PROJECT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PROJECT_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const KEY_A = generateApiKey();
const KEY_B = generateApiKey();
const REVOKED_KEY = generateApiKey();

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";

interface ApiResponse {
  status: number;
  headers: Headers;
  body: unknown;
}

interface TestApi {
  repository: InMemoryTracingRepository;
  keyLookups: string[];
  send(path: string, init?: RequestInit & { key?: string | null }): Promise<ApiResponse>;
  postSpans(body: unknown, key?: string | null): Promise<ApiResponse>;
}

async function startApi(t: TestContext, overrides: Partial<V1Deps> = {}): Promise<TestApi> {
  const repository = createInMemoryTracingRepository();
  const keyLookups: string[] = [];
  const projectIdByHash: Record<string, string> = {
    [KEY_A.keyHash]: PROJECT_A,
    [KEY_B.keyHash]: PROJECT_B,
  };

  const v1: V1Deps = {
    findProjectIdByApiKey: (key) =>
      findProjectIdByApiKey(key, {
        repository: {
          findProjectIdByKeyHash: async (keyHash) => {
            keyLookups.push(keyHash);
            // REVOKED_KEY exists but is revoked, which the repository
            // reports exactly like an unknown key.
            return projectIdByHash[keyHash] ?? null;
          },
          createApiKey: () => Promise.reject(new Error("not used")),
        },
      }),
    ingestSpans: (projectId, spans) => ingestSpans(projectId, spans, { repository }),
    listTraces: (projectId, query) => listTraces(projectId, query, { repository }),
    getTraceDetail: (projectId, traceId) => getTraceDetail(projectId, traceId, { repository }),
    getTraceOutline: (projectId, traceId) => getTraceOutline(projectId, traceId, { repository }),
    getSpan: (projectId, traceId, spanId) => getSpan(projectId, traceId, spanId, { repository }),
    getCassette: (projectId, traceId) =>
      getCassette(projectId, traceId, { repository }, () => new Date("2026-06-01T12:00:00.000Z")),
    getDiff: (projectId, base, head) => getDiff(projectId, base, head, { repository }),
    ingestMaxBodyBytes: DEFAULT_INGEST_MAX_BODY_BYTES,
    ...overrides,
  };

  const server = createApp({ v1 }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected the test server to listen on a TCP port");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  async function send(
    path: string,
    { key = KEY_A.key, headers, ...init }: RequestInit & { key?: string | null } = {},
  ): Promise<ApiResponse> {
    const allHeaders = new Headers(headers);
    if (key !== null) {
      allHeaders.set("authorization", `Bearer ${key}`);
    }

    const response = await fetch(`${baseUrl}${path}`, { ...init, headers: allHeaders });
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      body: text.length === 0 ? null : JSON.parse(text),
    };
  }

  return {
    repository,
    keyLookups,
    send,
    postSpans(body, key = KEY_A.key) {
      return send("/v1/spans", {
        key,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    },
  };
}

function span(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    traceId: TRACE_ID,
    spanId: "00f067aa0ba902b7",
    name: "agent",
    kind: "agent",
    status: "ok",
    startTime: "2026-01-01T00:00:00Z",
    endTime: "2026-01-01T00:00:03Z",
    ...overrides,
  };
}

const THREE_SPANS = [
  span({ input: { question: "weather in Oslo?" }, output: "Sunny" }),
  span({
    spanId: "00f067aa0ba902b8",
    parentSpanId: "00f067aa0ba902b7",
    name: "llm.chat",
    kind: "llm",
    startTime: "2026-01-01T00:00:00.100Z",
    endTime: "2026-01-01T00:00:01.400Z",
    model: "claude-opus-5-5",
    provider: "anthropic",
    inputTokens: 42,
    outputTokens: 7,
    costUsd: 0.00063,
  }),
  span({
    spanId: "00f067aa0ba902b9",
    parentSpanId: "00f067aa0ba902b7",
    name: "get_weather",
    kind: "tool",
    status: "error",
    startTime: "2026-01-01T00:00:01.500Z",
    endTime: "2026-01-01T00:00:02.000Z",
    error: { type: "TimeoutError", message: "weather API timed out" },
  }),
];

function errorCode(response: ApiResponse): unknown {
  const body = response.body as { error?: { code?: unknown } } | null;
  return body?.error?.code;
}

// ---------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------

test("POST /v1/spans without an API key is a 401 and stores nothing", async (t) => {
  const api = await startApi(t);

  const response = await api.postSpans({ spans: THREE_SPANS }, null);

  assert.equal(response.status, 401);
  assert.equal(errorCode(response), "UNAUTHORIZED");
  assert.equal(response.headers.get("www-authenticate"), 'Bearer realm="reincarn8"');
  assert.equal(api.repository.ingestCalls.length, 0);
});

test("an unknown, revoked or malformed key is a 401", async (t) => {
  const api = await startApi(t);

  for (const key of [generateApiKey().key, REVOKED_KEY.key, "not-a-key"]) {
    const response = await api.postSpans({ spans: THREE_SPANS }, key);
    assert.equal(response.status, 401, key);
    assert.deepEqual(response.body, {
      error: { code: "UNAUTHORIZED", message: "Invalid or revoked API key" },
    });
  }

  // The malformed key never reached the repository.
  assert.equal(api.keyLookups.length, 2);
  assert.equal(api.repository.ingestCalls.length, 0);
});

test("authentication runs before the body is read: no key beats an oversized body", async (t) => {
  const api = await startApi(t, { ingestMaxBodyBytes: 64 });

  const response = await api.postSpans({ spans: THREE_SPANS }, null);

  assert.equal(response.status, 401);
});

test("every /v1 path requires a key, including unknown ones", async (t) => {
  const api = await startApi(t);

  assert.equal((await api.send("/v1/nope", { key: null })).status, 401);
  const authed = await api.send("/v1/nope");
  assert.equal(authed.status, 404);
  assert.equal(errorCode(authed), "NOT_FOUND");
});

test("/health stays unauthenticated, and the removed /runs API is a JSON 404", async (t) => {
  const api = await startApi(t);

  const health = await api.send("/health", { key: null });
  const runs = await api.send("/runs", { key: null });

  assert.equal(health.status, 200);
  assert.deepEqual(health.body, { status: "ok" });
  assert.equal(runs.status, 404);
  assert.equal(errorCode(runs), "NOT_FOUND");
});

// ---------------------------------------------------------------------
// Ingestion
// ---------------------------------------------------------------------

test("a valid batch is stored for the key's project and counted", async (t) => {
  const api = await startApi(t);

  const response = await api.postSpans({ spans: THREE_SPANS });

  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { accepted: 3, duplicates: 0 });
  assert.equal(api.repository.ingestCalls.length, 1);
  assert.equal(api.repository.ingestCalls[0]?.projectId, PROJECT_A);
  assert.deepEqual(
    api.repository.ingestCalls[0]?.spans.map((stored) => stored.startTime),
    ["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.100Z", "2026-01-01T00:00:01.500Z"],
  );
});

test("re-sending a batch reports duplicates instead of storing them again", async (t) => {
  const api = await startApi(t);

  await api.postSpans({ spans: THREE_SPANS });
  const retry = await api.postSpans({ spans: THREE_SPANS });
  const partial = await api.postSpans({
    spans: [THREE_SPANS[0], span({ spanId: "00f067aa0ba902ba", parentSpanId: "00f067aa0ba902b7" })],
  });

  assert.deepEqual(retry.body, { accepted: 0, duplicates: 3 });
  assert.deepEqual(partial.body, { accepted: 1, duplicates: 1 });
  assert.equal(api.repository.spansByProject.get(PROJECT_A)?.size, 4);
});

test("the same ids in two projects are two different spans", async (t) => {
  const api = await startApi(t);

  await api.postSpans({ spans: THREE_SPANS }, KEY_A.key);
  const response = await api.postSpans({ spans: THREE_SPANS }, KEY_B.key);

  assert.deepEqual(response.body, { accepted: 3, duplicates: 0 });
  assert.equal(api.repository.ingestCalls[1]?.projectId, PROJECT_B);
});

test("an invalid span rejects the whole batch with a 400 that lists every problem", async (t) => {
  const api = await startApi(t);

  const response = await api.postSpans({
    spans: [
      THREE_SPANS[0],
      span({ spanId: "00f067aa0ba902b8", kind: "chain", startTime: "yesterday" }),
      span({ spanId: "00f067aa0ba902b9", status: "error" }),
    ],
  });

  assert.equal(response.status, 400);
  assert.deepEqual(response.body, {
    error: {
      code: "VALIDATION_ERROR",
      message: "Batch rejected, no spans were stored: 3 problem(s) in 2 span(s)",
      details: [
        {
          index: 1,
          field: "kind",
          message: "must be one of: agent, llm, tool, retrieval, function",
        },
        {
          index: 1,
          field: "startTime",
          message:
            "must be an RFC 3339 timestamp from 1970 on with a Z or ±hh:mm offset, " +
            "such as 2026-01-01T12:00:00.000Z",
        },
        { index: 2, field: "error", message: 'is required when status is "error"' },
      ],
    },
  });
  assert.equal(api.repository.ingestCalls.length, 0);
});

test("a batch repeating a (traceId, spanId) pair is a 400", async (t) => {
  const api = await startApi(t);

  const response = await api.postSpans({ spans: [THREE_SPANS[0], THREE_SPANS[0]] });

  assert.equal(response.status, 400);
  assert.deepEqual((response.body as { error: { details: unknown } }).error.details, [
    { index: 1, field: "spanId", message: "repeats the traceId and spanId of the span at index 0" },
  ]);
});

test("a body that is not a batch is a 400 without per-span details", async (t) => {
  const api = await startApi(t);

  for (const body of [[], { spans: [] }, { spans: {} }, { traces: THREE_SPANS }]) {
    const response = await api.postSpans(body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(errorCode(response), "VALIDATION_ERROR");
    assert.equal(
      Object.prototype.hasOwnProperty.call((response.body as { error: object }).error, "details"),
      false,
    );
  }
});

test("malformed JSON is a 400", async (t) => {
  const api = await startApi(t);

  const response = await api.send("/v1/spans", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"spans": [',
  });

  assert.equal(response.status, 400);
  assert.equal(errorCode(response), "MALFORMED_JSON");
});

test("a non-JSON content type is not parsed and is rejected as a 400", async (t) => {
  const api = await startApi(t);

  const response = await api.send("/v1/spans", {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: JSON.stringify({ spans: THREE_SPANS }),
  });

  assert.equal(response.status, 400);
  assert.equal(errorCode(response), "VALIDATION_ERROR");
});

test("a body over INGEST_MAX_BODY_BYTES is a 413 with the standard error shape", async (t) => {
  const api = await startApi(t, { ingestMaxBodyBytes: 1024 });

  const response = await api.postSpans({ spans: [span({ input: "x".repeat(2000) })] });

  assert.equal(response.status, 413);
  assert.deepEqual(response.body, {
    error: { code: "PAYLOAD_TOO_LARGE", message: "Request body exceeds the 1024-byte limit" },
  });
  assert.equal(api.repository.ingestCalls.length, 0);
});

test("the size limit applies after decompression, so gzip cannot slip past it", async (t) => {
  const api = await startApi(t, { ingestMaxBodyBytes: 1024 });
  const compressed = gzipSync(JSON.stringify({ spans: [span({ input: "x".repeat(50_000) })] }));
  assert.ok(compressed.length < 1024, "the compressed body itself is under the limit");

  const response = await api.send("/v1/spans", {
    method: "POST",
    headers: { "content-type": "application/json", "content-encoding": "gzip" },
    body: compressed,
  });

  assert.equal(response.status, 413);
  assert.equal(errorCode(response), "PAYLOAD_TOO_LARGE");
});

test("a gzipped batch under the limit is accepted", async (t) => {
  const api = await startApi(t);

  const response = await api.send("/v1/spans", {
    method: "POST",
    headers: { "content-type": "application/json", "content-encoding": "gzip" },
    body: gzipSync(JSON.stringify({ spans: THREE_SPANS })),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { accepted: 3, duplicates: 0 });
});

test("a body that does not decompress is a 400, not a 500, on every route that reads one", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const api = await startApi(t);
  const json = JSON.stringify({ spans: THREE_SPANS });
  const encodings: Array<[string, Buffer]> = [
    ["gzip", gzipSync(json)],
    ["deflate", deflateSync(json)],
    ["br", brotliCompressSync(json)],
  ];
  for (const path of ["/v1/spans", "/otlp/v1/traces"]) {
    for (const [encoding, compressed] of encodings) {
      for (const body of [Buffer.from("not compressed at all"), compressed.subarray(0, compressed.length - 10)]) {
        const response = await api.send(path, {
          method: "POST",
          headers: { "content-type": "application/json", "content-encoding": encoding },
          body: new Uint8Array(body),
        });
        assert.equal(response.status, 400, `${path} ${encoding}`);
        const message = "Request body could not be decompressed";
        assert.deepEqual(
          response.body,
          path === "/v1/spans" ? { error: { code: "BAD_REQUEST", message } } : { code: 3, message },
        );
      }
    }
  }
  assert.equal(logged.mock.callCount(), 0, "not logged as a server error");
  assert.equal(api.repository.ingestCalls.length, 0);
});

test("an unsupported Content-Encoding or charset is a 415, not a 500", async (t) => {
  const api = await startApi(t);
  const cases: Array<[Record<string, string>, string]> = [
    [{ "content-type": "application/json", "content-encoding": "zstd" }, "Content-Encoding"],
    [{ "content-type": "application/json; charset=latin1" }, "charset"],
  ];

  for (const [headers, mention] of cases) {
    const response = await api.send("/v1/spans", {
      method: "POST",
      headers,
      body: JSON.stringify({ spans: THREE_SPANS }),
    });

    assert.equal(response.status, 415, JSON.stringify(headers));
    assert.equal(errorCode(response), "UNSUPPORTED_MEDIA_TYPE");
    assert.match((response.body as { error: { message: string } }).error.message, new RegExp(mention));
  }
  assert.equal(api.repository.ingestCalls.length, 0);
});

test("a repository failure is a 500 that does not leak details", async (t) => {
  t.mock.method(console, "error", () => {});
  const api = await startApi(t, {
    ingestSpans: () => Promise.reject(new Error("connection to 10.0.0.5 refused")),
  });

  const response = await api.postSpans({ spans: THREE_SPANS });

  assert.equal(response.status, 500);
  assert.equal(JSON.stringify(response.body).includes("10.0.0.5"), false);
  assert.equal(errorCode(response), "INTERNAL_ERROR");
});

// ---------------------------------------------------------------------
// Limits: nesting depth and attribute count
// ---------------------------------------------------------------------

/** The deepest a span's input, output or attributes may nest. */
const DEPTH_LIMIT = 128;

/** `depth` nested arrays, as JSON text: JSON.stringify cannot build them. */
function nestedArrays(depth: number): string {
  return "[".repeat(depth) + "]".repeat(depth);
}

/** A batch of one span whose `field` is the given JSON text. */
function batchWith(field: "input" | "output" | "attributes", json: string): string {
  const text = JSON.stringify({ spans: [{ ...THREE_SPANS[0], [field]: "@NESTED@" }] });
  return text.replace('"@NESTED@"', () => json);
}

function postText(api: TestApi, body: string): Promise<ApiResponse> {
  return api.send("/v1/spans", { method: "POST", headers: { "content-type": "application/json" }, body });
}

function oneIssue(field: string, message: string) {
  return {
    error: {
      code: "VALIDATION_ERROR",
      message: "Batch rejected, no spans were stored: 1 problem(s) in 1 span(s)",
      details: [{ index: 0, field, message }],
    },
  };
}

test("a payload nested deeper than the limit is a 400 naming the field, and the server keeps serving", async (t) => {
  const api = await startApi(t);
  const message = `must not be nested more than ${DEPTH_LIMIT} levels deep`;
  const cases = [
    ["input", nestedArrays(100_000)],
    ["output", nestedArrays(DEPTH_LIMIT + 1)],
    // The attributes object is a level of its own.
    ["attributes", `{"deep":${nestedArrays(DEPTH_LIMIT)}}`],
  ] as const;
  for (const [field, json] of cases) {
    const response = await postText(api, batchWith(field, json));
    assert.equal(response.status, 400, field);
    assert.deepEqual(response.body, oneIssue(field, message), field);
  }
  assert.equal(api.repository.ingestCalls.length, 0);

  const atLimit = await postText(api, batchWith("input", nestedArrays(DEPTH_LIMIT)));
  assert.equal(atLimit.status, 200);
  assert.deepEqual(atLimit.body, { accepted: 1, duplicates: 0 });
});

test("a body of nothing but nested arrays, up to the size limit, is a 400", async (t) => {
  const api = await startApi(t);
  const depth = Math.floor((DEFAULT_INGEST_MAX_BODY_BYTES - batchWith("input", "").length) / 2);
  const body = batchWith("input", nestedArrays(depth));
  assert.ok(body.length <= DEFAULT_INGEST_MAX_BODY_BYTES);

  const response = await postText(api, body);

  assert.equal(response.status, 400);
  assert.equal(errorCode(response), "VALIDATION_ERROR");
  assert.equal((await api.postSpans({ spans: THREE_SPANS })).status, 200);
});

test("a span with more than 256 attributes is a 400; 256 are stored", async (t) => {
  const api = await startApi(t);
  const attributes = (count: number) =>
    Object.fromEntries(Array.from({ length: count }, (_, index) => [`key.${index}`, index]));

  const tooMany = await api.postSpans({ spans: [{ ...THREE_SPANS[0], attributes: attributes(257) }] });
  assert.equal(tooMany.status, 400);
  assert.deepEqual(tooMany.body, oneIssue("attributes", "must have at most 256 keys; got 257"));

  const atLimit = await api.postSpans({ spans: [{ ...THREE_SPANS[0], attributes: attributes(256) }] });
  assert.equal(atLimit.status, 200);
});

test("a 500 never carries the error's message, its stack or SQL text", async (t) => {
  t.mock.method(console, "error", () => {});
  const failure = new Error('duplicate key value violates unique constraint "spans_pkey": INSERT INTO spans (trace_id) VALUES ($1)');
  const api = await startApi(t, { ingestSpans: () => Promise.reject(failure) });

  const response = await api.postSpans({ spans: THREE_SPANS });

  assert.equal(response.status, 500);
  assert.deepEqual(response.body, { error: { code: "INTERNAL_ERROR", message: "Internal server error" } });
});

// ---------------------------------------------------------------------
// GET /v1/traces/:traceId
// ---------------------------------------------------------------------

interface SpanNodeBody {
  spanId: string;
  durationMs: number;
  children: SpanNodeBody[];
  [field: string]: unknown;
}

interface TraceDetailBody {
  trace: Record<string, unknown>;
  spans: SpanNodeBody[];
  orphans: SpanNodeBody[];
}

/** spanId of each node with its children, for comparing tree shapes. */
function shape(nodes: SpanNodeBody[]): unknown[] {
  return nodes.map((node) =>
    node.children.length === 0 ? node.spanId : { [node.spanId]: shape(node.children) },
  );
}

test("GET /v1/traces/:traceId returns the summary and the span tree", async (t) => {
  const api = await startApi(t);
  await api.postSpans({ spans: THREE_SPANS });

  const response = await api.send(`/v1/traces/${TRACE_ID}`);

  assert.equal(response.status, 200);
  const body = response.body as TraceDetailBody;
  assert.deepEqual(body.trace, {
    traceId: TRACE_ID,
    name: "agent",
    rootSpanId: "00f067aa0ba902b7",
    // The root recovered from the failed tool call: the trace is ok, and
    // errorCount still shows the failure.
    status: "ok",
    startTime: "2026-01-01T00:00:00.000Z",
    endTime: "2026-01-01T00:00:03.000Z",
    durationMs: 3000,
    spanCount: 3,
    errorCount: 1,
    inputTokens: 42,
    outputTokens: 7,
    costUsd: 0.00063,
    costSource: "reported",
    llmSpanCount: 1,
    unpricedLlmSpanCount: 0,
    unpricedCostNote: null,
    updatedAt: "2026-06-01T00:00:00.000Z",
    replayOf: null,
  });
  assert.deepEqual(shape(body.spans), [
    { "00f067aa0ba902b7": ["00f067aa0ba902b8", "00f067aa0ba902b9"] },
  ]);
  assert.deepEqual(body.orphans, []);

  const [root] = body.spans;
  assert.equal(root?.durationMs, 3000);
  assert.deepEqual(
    root?.children.map((child) => child.durationMs),
    [1300, 500],
  );
  assert.deepEqual(root?.children[1]?.error, {
    type: "TimeoutError",
    message: "weather API timed out",
  });
  assert.equal(root?.children[0]?.costUsd, 0.00063);
});

test("trace status is the root span's, or any error's before the root arrives", async (t) => {
  const api = await startApi(t);
  const id = (digit: string) => digit.repeat(32);
  const failed = { status: "error", error: { message: "boom" } };
  const root = (traceId: string, overrides: Record<string, unknown> = {}) =>
    span({ traceId, ...overrides });
  const child = (traceId: string, overrides: Record<string, unknown> = {}) =>
    span({
      traceId,
      spanId: "00f067aa0ba902b8",
      parentSpanId: "00f067aa0ba902b7",
      startTime: "2026-01-01T00:00:01Z",
      endTime: "2026-01-01T00:00:02Z",
      ...overrides,
    });
  // A second parentless span, later than the first: the first stays root.
  const laterRoot = (traceId: string, overrides: Record<string, unknown> = {}) =>
    span({
      traceId,
      spanId: "00f067aa0ba902c0",
      startTime: "2026-01-01T00:00:01Z",
      ...overrides,
    });

  const cases: Array<{ label: string; spans: Array<Record<string, unknown>>; status: string }> = [
    {
      label: "failed root, ok child",
      spans: [root(id("a"), failed), child(id("a"))],
      status: "error",
    },
    {
      label: "ok root, failed child",
      spans: [root(id("b")), child(id("b"), failed)],
      status: "ok",
    },
    { label: "no root yet, failed child", spans: [child(id("c"), failed)], status: "error" },
    { label: "no root yet, ok child", spans: [child(id("d"))], status: "ok" },
    {
      label: "two roots, the earliest ok",
      spans: [root(id("e")), laterRoot(id("e"), failed)],
      status: "ok",
    },
    {
      label: "two roots, the earliest failed",
      spans: [root(id("f"), failed), laterRoot(id("f"))],
      status: "error",
    },
  ];

  for (const { label, spans, status } of cases) {
    assert.equal((await api.postSpans({ spans })).status, 200, label);
    const traceId = spans[0]?.traceId;
    const trace = ((await api.send(`/v1/traces/${String(traceId)}`)).body as TraceDetailBody)
      .trace;
    const hasRoot = spans.some((candidate) => candidate.parentSpanId === undefined);
    assert.deepEqual(
      {
        status: trace.status,
        rootSpanId: trace.rootSpanId,
        errorCount: trace.errorCount,
      },
      {
        status,
        rootSpanId: hasRoot ? "00f067aa0ba902b7" : null,
        errorCount: spans.filter((candidate) => candidate.status === "error").length,
      },
      label,
    );
  }
});

test("input and output: an unrecorded value is absent, a recorded null stays null", async (t) => {
  const api = await startApi(t);
  await api.postSpans({
    spans: [
      span({ input: null }),
      span({ spanId: "00f067aa0ba902b8", parentSpanId: "00f067aa0ba902b7", output: [null] }),
    ],
  });

  const body = (await api.send(`/v1/traces/${TRACE_ID}`)).body as TraceDetailBody;
  const root = body.spans[0];
  const child = root?.children[0];

  assert.equal(Object.prototype.hasOwnProperty.call(root, "input"), true);
  assert.equal(root?.input, null);
  assert.equal(Object.prototype.hasOwnProperty.call(root, "output"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(child, "input"), false);
  assert.deepEqual(child?.output, [null]);
});

test("a span whose parent has not arrived is an orphan until it does", async (t) => {
  const api = await startApi(t);
  const [root, llm, tool] = THREE_SPANS;
  const grandchild = span({
    spanId: "00f067aa0ba902c0",
    parentSpanId: "00f067aa0ba902b9",
    name: "http.get",
    kind: "function",
    startTime: "2026-01-01T00:00:01.600Z",
    endTime: "2026-01-01T00:00:01.900Z",
  });

  await api.postSpans({ spans: [llm, grandchild] });
  const before = (await api.send(`/v1/traces/${TRACE_ID}`)).body as TraceDetailBody;

  assert.equal(before.trace.name, null);
  assert.equal(before.trace.rootSpanId, null);
  assert.deepEqual(before.spans, []);
  assert.deepEqual(shape(before.orphans), ["00f067aa0ba902b8", "00f067aa0ba902c0"]);

  await api.postSpans({ spans: [tool] });
  const middle = (await api.send(`/v1/traces/${TRACE_ID}`)).body as TraceDetailBody;
  assert.deepEqual(shape(middle.orphans), [
    "00f067aa0ba902b8",
    { "00f067aa0ba902b9": ["00f067aa0ba902c0"] },
  ]);

  await api.postSpans({ spans: [root] });
  const after = (await api.send(`/v1/traces/${TRACE_ID}`)).body as TraceDetailBody;
  assert.deepEqual(shape(after.spans), [
    { "00f067aa0ba902b7": ["00f067aa0ba902b8", { "00f067aa0ba902b9": ["00f067aa0ba902c0"] }] },
  ]);
  assert.deepEqual(after.orphans, []);
  assert.equal(after.trace.name, "agent");
});

test("siblings are ordered by startTime, then sequence, then spanId", async (t) => {
  const api = await startApi(t);
  const child = (spanId: string, startTime: string) =>
    span({ spanId, parentSpanId: "00f067aa0ba902b7", startTime, endTime: startTime });

  await api.postSpans({
    spans: [
      child("00000000000000c2", "2026-01-01T00:00:02Z"),
      child("00000000000000b2", "2026-01-01T00:00:01Z"),
      child("00000000000000a2", "2026-01-01T00:00:02Z"),
      span(),
      child("00000000000000d1", "2026-01-01T00:00:00.5Z"),
    ],
  });

  const body = (await api.send(`/v1/traces/${TRACE_ID}`)).body as TraceDetailBody;
  assert.deepEqual(shape(body.spans), [
    {
      "00f067aa0ba902b7": [
        "00000000000000d1",
        "00000000000000b2",
        "00000000000000a2",
        "00000000000000c2",
      ],
    },
  ]);
});

test("two siblings started in the same millisecond come back in sequence order", async (t) => {
  const api = await startApi(t);
  const sameMs = "2026-01-01T00:00:01.000Z";
  // Sent in the opposite order, with span ids that sort the other way.
  const second = span({
    spanId: "00000000000000a1",
    parentSpanId: "00f067aa0ba902b7",
    startTime: sameMs,
    endTime: sameMs,
    sequence: 2,
  });
  const first = span({
    spanId: "00000000000000f1",
    parentSpanId: "00f067aa0ba902b7",
    startTime: sameMs,
    endTime: sameMs,
    sequence: 1,
  });

  await api.postSpans({ spans: [second, span({ sequence: 0 }), first] });

  const body = (await api.send(`/v1/traces/${TRACE_ID}`)).body as TraceDetailBody;
  assert.deepEqual(shape(body.spans), [
    { "00f067aa0ba902b7": ["00000000000000f1", "00000000000000a1"] },
  ]);
  const [root] = body.spans;
  assert.equal(root?.sequence, 0);
  assert.deepEqual(
    root?.children.map((child) => child.sequence),
    [1, 2],
  );
});

test("a span sent without a sequence reads back with sequence null", async (t) => {
  const api = await startApi(t);
  await api.postSpans({ spans: [span()] });

  const body = (await api.send(`/v1/traces/${TRACE_ID}`)).body as TraceDetailBody;
  const [root] = body.spans;
  assert.equal(Object.prototype.hasOwnProperty.call(root, "sequence"), true);
  assert.equal(root?.sequence, null);
});

test("another project's trace is a 404, identical to a trace that does not exist", async (t) => {
  const api = await startApi(t);
  await api.postSpans({ spans: THREE_SPANS }, KEY_A.key);

  const otherProject = await api.send(`/v1/traces/${TRACE_ID}`, { key: KEY_B.key });
  await api.postSpans({ spans: [span({ traceId: "c".repeat(32) })] }, KEY_B.key);
  const missing = await api.send(`/v1/traces/${"d".repeat(32)}`, { key: KEY_B.key });

  assert.equal(otherProject.status, 404);
  assert.deepEqual(otherProject.body, {
    error: { code: "NOT_FOUND", message: `Trace not found: ${TRACE_ID}` },
  });
  assert.equal(missing.status, 404);
  assert.equal(errorCode(missing), "NOT_FOUND");
});

test("a malformed trace id is a 404", async (t) => {
  const api = await startApi(t);
  await api.postSpans({ spans: THREE_SPANS });

  for (const traceId of [TRACE_ID.toUpperCase(), TRACE_ID.slice(1), `${TRACE_ID}0`, "x", "%20"]) {
    const response = await api.send(`/v1/traces/${traceId}`);
    assert.equal(response.status, 404, traceId);
    assert.equal(errorCode(response), "NOT_FOUND");
  }
});

test("GET /v1/traces and /v1/traces/:traceId require a key", async (t) => {
  const api = await startApi(t);

  assert.equal((await api.send("/v1/traces", { key: null })).status, 401);
  assert.equal((await api.send(`/v1/traces/${TRACE_ID}`, { key: null })).status, 401);
});

// ---------------------------------------------------------------------
// GET /v1/traces
// ---------------------------------------------------------------------

interface TracePageBody {
  traces: Array<{ traceId: string; startTime: string }>;
  nextCursor: string | null;
}

/** One single-span trace per id, started at the given second of 2026-01-01. */
async function ingestTraces(api: TestApi, startSeconds: Record<string, number>, key = KEY_A.key) {
  const spans = Object.entries(startSeconds).map(([traceId, second]) => {
    const startTime = `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
    return span({ traceId, startTime, endTime: startTime });
  });
  const response = await api.postSpans({ spans }, key);
  assert.equal(response.status, 200);
}

const T1 = "1".repeat(32);
const T2 = "2".repeat(32);
const T3 = "3".repeat(32);
const T4 = "4".repeat(32);
const T5 = "5".repeat(32);

test("GET /v1/traces pages newest first with an opaque cursor until nextCursor is null", async (t) => {
  const api = await startApi(t);
  // T2 and T4 start at the same instant: trace id breaks the tie, descending.
  await ingestTraces(api, { [T1]: 10, [T2]: 30, [T3]: 20, [T4]: 30, [T5]: 40 });

  const pages: TracePageBody[] = [];
  let path = "/v1/traces?limit=2";
  for (;;) {
    const response = await api.send(path);
    assert.equal(response.status, 200);
    const page = response.body as TracePageBody;
    pages.push(page);
    if (page.nextCursor === null) {
      break;
    }
    assert.match(page.nextCursor, /^[A-Za-z0-9_-]+$/);
    path = `/v1/traces?limit=2&cursor=${page.nextCursor}`;
  }

  assert.deepEqual(
    pages.map((page) => page.traces.map((trace) => trace.traceId)),
    [[T5, T4], [T2, T3], [T1]],
  );
});

test("a last page that is exactly full has no nextCursor, so there is no empty page", async (t) => {
  const api = await startApi(t);
  await ingestTraces(api, { [T1]: 1, [T2]: 2, [T3]: 3, [T4]: 4 });

  const first = (await api.send("/v1/traces?limit=2")).body as TracePageBody;
  const second = (await api.send(`/v1/traces?limit=2&cursor=${first.nextCursor}`))
    .body as TracePageBody;

  assert.equal(second.traces.length, 2);
  assert.equal(second.nextCursor, null);
});

test("GET /v1/traces defaults to 20 traces and lists only the key's project", async (t) => {
  const api = await startApi(t);
  const many = Object.fromEntries(
    Array.from({ length: 25 }, (_, index) => [(index + 1).toString(16).padStart(32, "0"), index]),
  );
  await ingestTraces(api, many);
  await ingestTraces(api, { [T5]: 59 }, KEY_B.key);

  const projectA = (await api.send("/v1/traces")).body as TracePageBody;
  const projectB = (await api.send("/v1/traces", { key: KEY_B.key })).body as TracePageBody;
  const empty = await startApi(t);
  const none = (await empty.send("/v1/traces")).body as TracePageBody;

  assert.equal(projectA.traces.length, 20);
  assert.notEqual(projectA.nextCursor, null);
  assert.equal(projectA.traces.some((trace) => trace.traceId === T5), false);
  assert.deepEqual(
    projectB.traces.map((trace) => trace.traceId),
    [T5],
  );
  assert.deepEqual(none, { traces: [], nextCursor: null });
});

test("an invalid limit is a 400", async (t) => {
  const api = await startApi(t);

  for (const query of ["limit=0", "limit=101", "limit=abc", "limit=2.5", "limit=1&limit=2"]) {
    const response = await api.send(`/v1/traces?${query}`);
    assert.equal(response.status, 400, query);
    assert.deepEqual(response.body, {
      error: { code: "VALIDATION_ERROR", message: "limit must be an integer from 1 to 100" },
    });
  }
});

test("a malformed or tampered cursor is a 400, never a 500 or a silent restart", async (t) => {
  const api = await startApi(t);
  await ingestTraces(api, { [T1]: 1, [T2]: 2 });
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const valid = encodeCursor({ startTime: "2026-01-01T00:00:02.000Z", traceId: T2 });

  const cursors = [
    "not-a-cursor!",
    "abc",
    `${valid}x`,
    encode({ v: 2, t: "2026-01-01T00:00:02.000Z", id: T2 }),
    encode({ v: 1, t: "2026-02-30T00:00:00.000Z", id: T2 }),
    encode({ v: 1, t: "2026-01-01T00:00:02Z", id: T2 }),
    encode({ v: 1, t: "2026-01-01T00:00:02.000Z", id: "ZZ" }),
    encode([1, 2]),
    "a".repeat(300),
  ];

  for (const cursor of cursors) {
    const response = await api.send(`/v1/traces?cursor=${encodeURIComponent(cursor)}`);
    assert.equal(response.status, 400, cursor);
    assert.equal(errorCode(response), "VALIDATION_ERROR");
  }

  const repeated = await api.send(`/v1/traces?cursor=${valid}&cursor=${valid}`);
  assert.equal(repeated.status, 400);
});

test("an empty cursor means the first page", async (t) => {
  const api = await startApi(t);
  await ingestTraces(api, { [T1]: 1 });

  const response = await api.send("/v1/traces?cursor=");

  assert.equal(response.status, 200);
  assert.deepEqual(
    (response.body as TracePageBody).traces.map((trace) => trace.traceId),
    [T1],
  );
});

// ---------------------------------------------------------------------
// GET /v1/traces/:traceId?payloads=false
// ---------------------------------------------------------------------

const PAYLOAD_FIELDS = ["input", "output", "attributes"];

function walk(nodes: SpanNodeBody[]): SpanNodeBody[] {
  return nodes.flatMap((node) => [node, ...walk(node.children)]);
}

test("payloads=false returns the same tree without input, output and attributes", async (t) => {
  const api = await startApi(t);
  await api.postSpans({
    spans: [
      ...THREE_SPANS,
      // A recorded null still counts as recorded.
      span({
        spanId: "00f067aa0ba902c0",
        parentSpanId: "00f067aa0ba902b7",
        name: "nulls",
        kind: "function",
        startTime: "2026-01-01T00:00:02.500Z",
        endTime: "2026-01-01T00:00:02.600Z",
        input: null,
        attributes: { "gen_ai.request.temperature": 0.2, "reincarn8.replay.mode": "cached" },
      }),
    ],
  });

  const full = (await api.send(`/v1/traces/${TRACE_ID}`)).body as TraceDetailBody;
  const explicit = (await api.send(`/v1/traces/${TRACE_ID}?payloads=true`)).body;
  const response = await api.send(`/v1/traces/${TRACE_ID}?payloads=false`);

  assert.deepEqual(explicit, full);
  assert.equal(response.status, 200);
  const outline = response.body as TraceDetailBody;
  assert.deepEqual(outline.trace, full.trace);
  assert.deepEqual(shape(outline.spans), shape(full.spans));
  assert.deepEqual(outline.orphans, []);

  const fullById = new Map(walk(full.spans).map((node) => [node.spanId, node]));
  for (const node of walk(outline.spans)) {
    const original = fullById.get(node.spanId);
    assert.ok(original !== undefined);
    for (const field of PAYLOAD_FIELDS) {
      assert.equal(field in node, false, `${node.spanId} must not have ${field}`);
    }
    // Every other field is unchanged.
    const { input, output, attributes, children, ...rest } = original;
    const { hasInput, hasOutput, payloadBytes, replayMode, children: outlineChildren, ...outlineRest } = node;
    assert.deepEqual(outlineRest, rest);
    // The one attribute an outline keeps.
    assert.equal(replayMode, (attributes as Record<string, unknown>)["reincarn8.replay.mode"] ?? null);
    assert.equal(hasInput, "input" in original);
    assert.equal(hasOutput, "output" in original);
    assert.equal(
      payloadBytes,
      ("input" in original ? JSON.stringify(input).length : 0) +
        ("output" in original ? JSON.stringify(output).length : 0) +
        JSON.stringify(attributes).length,
    );
    assert.equal(outlineChildren.length, children.length);
  }

  const byName = new Map(walk(outline.spans).map((node) => [node.name, node]));
  assert.deepEqual(
    [byName.get("agent")?.hasInput, byName.get("agent")?.hasOutput],
    [true, true],
  );
  assert.deepEqual(
    [byName.get("nulls")?.hasInput, byName.get("nulls")?.hasOutput],
    [true, false],
  );
  assert.deepEqual(byName.get("get_weather")?.error, {
    type: "TimeoutError",
    message: "weather API timed out",
  });
});

test("payloads must be true or false, given once", async (t) => {
  const api = await startApi(t);
  await api.postSpans({ spans: THREE_SPANS });

  for (const query of ["payloads=", "payloads=no", "payloads=FALSE", "payloads=0", "payloads=false&payloads=false"]) {
    const response = await api.send(`/v1/traces/${TRACE_ID}?${query}`);
    assert.equal(response.status, 400, query);
    assert.deepEqual(response.body, {
      error: { code: "VALIDATION_ERROR", message: 'payloads must be "true" or "false"' },
    });
  }
});

test("payloads=false keeps the 404s: malformed, missing and another project's trace", async (t) => {
  const api = await startApi(t);
  await api.postSpans({ spans: THREE_SPANS }, KEY_B.key);

  for (const traceId of [TRACE_ID, TRACE_ID.toUpperCase(), "nope"]) {
    const response = await api.send(`/v1/traces/${traceId}?payloads=false`);
    assert.equal(response.status, 404, traceId);
    assert.equal(errorCode(response), "NOT_FOUND");
  }
});

// ---------------------------------------------------------------------
// GET /v1/traces/:traceId/spans/:spanId
// ---------------------------------------------------------------------

test("GET /v1/traces/:traceId/spans/:spanId returns one span with every field", async (t) => {
  const api = await startApi(t);
  await api.postSpans({
    spans: [
      span({
        input: { question: "weather in Oslo?" },
        output: "Sunny",
        attributes: { "reincarn8.truncated_fields": ["input"] },
      }),
      THREE_SPANS[2],
    ],
  });

  const root = await api.send(`/v1/traces/${TRACE_ID}/spans/00f067aa0ba902b7`);
  const failed = await api.send(`/v1/traces/${TRACE_ID}/spans/00f067aa0ba902b9`);

  assert.equal(root.status, 200);
  assert.deepEqual(root.body, {
    span: {
      traceId: TRACE_ID,
      spanId: "00f067aa0ba902b7",
      parentSpanId: null,
      name: "agent",
      kind: "agent",
      status: "ok",
      startTime: "2026-01-01T00:00:00.000Z",
      endTime: "2026-01-01T00:00:03.000Z",
      sequence: null,
      error: null,
      model: null,
      provider: null,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      costSource: null,
      costNote: null,
      attributes: { "reincarn8.truncated_fields": ["input"] },
      input: { question: "weather in Oslo?" },
      output: "Sunny",
      durationMs: 3000,
    },
  });
  assert.equal(failed.status, 200);
  const failedSpan = (failed.body as { span: Record<string, unknown> }).span;
  assert.deepEqual(failedSpan.error, { type: "TimeoutError", message: "weather API timed out" });
  // Not recorded stays absent, as in the trace detail.
  assert.equal("input" in failedSpan, false);
  assert.equal("output" in failedSpan, false);
  assert.equal(failedSpan.durationMs, 500);
});

test("a span is a 404 when an id is malformed, it is missing, or it belongs to another trace or project", async (t) => {
  const api = await startApi(t);
  const OTHER_TRACE = "a".repeat(32);
  await api.postSpans({ spans: THREE_SPANS });
  await api.postSpans({ spans: [span({ traceId: OTHER_TRACE, spanId: "0000000000000001" })] });
  await api.postSpans({ spans: [span({ spanId: "0000000000000002" })] }, KEY_B.key);

  const paths = [
    // The span exists, but in another trace of this project.
    `/v1/traces/${TRACE_ID}/spans/0000000000000001`,
    // The span exists, in another project.
    `/v1/traces/${TRACE_ID}/spans/0000000000000002`,
    `/v1/traces/${TRACE_ID}/spans/ffffffffffffffff`,
    `/v1/traces/${TRACE_ID}/spans/00F067AA0BA902B7`,
    `/v1/traces/${TRACE_ID}/spans/00f067aa0ba902b`,
    `/v1/traces/${TRACE_ID.toUpperCase()}/spans/00f067aa0ba902b7`,
    `/v1/traces/not-a-trace/spans/00f067aa0ba902b7`,
  ];
  const bodies = [];
  for (const path of paths) {
    const response = await api.send(path);
    assert.equal(response.status, 404, path);
    assert.equal(errorCode(response), "NOT_FOUND");
    bodies.push(response.body);
  }

  // The other project sees its own span; this one never does.
  const own = await api.send(`/v1/traces/${TRACE_ID}/spans/0000000000000002`, { key: KEY_B.key });
  assert.equal(own.status, 200);
  assert.equal((await api.send(`/v1/traces/${TRACE_ID}/spans/00f067aa0ba902b7`, { key: null })).status, 401);
});

// ---------------------------------------------------------------------
// GET /v1/traces?status=&q=
// ---------------------------------------------------------------------

interface NamedTrace {
  traceId: string;
  second: number;
  name: string;
  status?: "ok" | "error";
}

/** Single-span traces with the given names and statuses. */
async function ingestNamed(api: TestApi, traces: NamedTrace[]): Promise<void> {
  const spans = traces.map(({ traceId, second, name, status = "ok" }) => {
    const startTime = `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
    return span({
      traceId,
      name,
      status,
      startTime,
      endTime: startTime,
      ...(status === "error" ? { error: { message: "failed" } } : {}),
    });
  });
  const response = await api.postSpans({ spans });
  assert.equal(response.status, 200);
}

function traceIds(response: ApiResponse): string[] {
  return (response.body as TracePageBody).traces.map((trace) => trace.traceId);
}

const T6 = "6".repeat(32);
const T7 = "7".repeat(32);

test("status= lists only traces with that status, and pages through them", async (t) => {
  const api = await startApi(t);
  await ingestNamed(api, [
    { traceId: T1, second: 1, name: "a", status: "error" },
    { traceId: T2, second: 2, name: "b" },
    { traceId: T3, second: 3, name: "c", status: "error" },
    { traceId: T4, second: 4, name: "d" },
    { traceId: T5, second: 5, name: "e", status: "error" },
  ]);

  assert.deepEqual(traceIds(await api.send("/v1/traces?status=ok")), [T4, T2]);
  assert.deepEqual(traceIds(await api.send("/v1/traces?status=")), [T5, T4, T3, T2, T1]);

  const first = await api.send("/v1/traces?status=error&limit=2");
  const cursor = (first.body as TracePageBody).nextCursor;
  assert.deepEqual(traceIds(first), [T5, T3]);
  assert.notEqual(cursor, null);
  const second = await api.send(`/v1/traces?status=error&limit=2&cursor=${cursor}`);
  assert.deepEqual(traceIds(second), [T1]);
  assert.equal((second.body as TracePageBody).nextCursor, null);
});

test("q= matches names containing the text, ignoring case, with wildcards taken literally", async (t) => {
  const api = await startApi(t);
  await ingestNamed(api, [
    { traceId: T1, second: 1, name: "Weather-Agent" },
    { traceId: T2, second: 2, name: "support bot" },
    { traceId: T3, second: 3, name: "50% off" },
    { traceId: T4, second: 4, name: "a_b" },
    { traceId: T5, second: 5, name: "axb" },
    { traceId: T6, second: 6, name: "back\\slash" },
    { traceId: T7, second: 7, name: "weather report", status: "error" },
  ]);
  const search = async (query: string) =>
    traceIds(await api.send(`/v1/traces?${query}`));

  assert.deepEqual(await search("q=WEATHER"), [T7, T1]);
  assert.deepEqual(await search("q=%20%20weather%20"), [T7, T1], "surrounding spaces are ignored");
  assert.deepEqual(await search("q=weather&status=ok"), [T1]);
  assert.deepEqual(await search("q=%25"), [T3], "% is not a wildcard");
  assert.deepEqual(await search("q=a_b"), [T4], "_ is not a wildcard");
  assert.deepEqual(await search("q=%5C"), [T6], "a backslash matches itself");
  assert.deepEqual(await search("q=nothing-like-this"), []);
  assert.deepEqual(await search("q=%20%20"), [T7, T6, T5, T4, T3, T2, T1], "blank means no filter");
});

test("invalid status or q is a 400", async (t) => {
  const api = await startApi(t);
  const cases: Array<[string, string]> = [
    ["status=failed", 'status must be "ok" or "error"'],
    ["status=OK", 'status must be "ok" or "error"'],
    ["status=ok&status=error", 'status must be "ok" or "error"'],
    ["q=a&q=b", "q must be given at most once"],
    [`q=${"x".repeat(201)}`, "q must be at most 200 characters"],
    ["q=a%00b", "q must not contain a NUL character"],
  ];

  for (const [query, message] of cases) {
    const response = await api.send(`/v1/traces?${query}`);
    assert.equal(response.status, 400, query);
    assert.deepEqual(response.body, { error: { code: "VALIDATION_ERROR", message } });
  }
  assert.equal((await api.send(`/v1/traces?q=${"x".repeat(200)}`)).status, 200);
});

test("a cursor only works with the filters it was issued for", async (t) => {
  const api = await startApi(t);
  await ingestNamed(api, [
    { traceId: T1, second: 1, name: "weather", status: "error" },
    { traceId: T2, second: 2, name: "weather", status: "error" },
    { traceId: T3, second: 3, name: "weather" },
    { traceId: T4, second: 4, name: "weather", status: "error" },
  ]);
  const cursorOf = async (query: string) =>
    (((await api.send(`/v1/traces?limit=1&${query}`)).body as TracePageBody).nextCursor ?? "");

  const unfiltered = await cursorOf("");
  const errors = await cursorOf("status=error");
  const named = await cursorOf("q=weather");
  const both = await cursorOf("status=error&q=Weather");

  const mismatches: Array<[string, string]> = [
    ["status=error", unfiltered],
    ["", errors],
    ["status=ok", errors],
    ["q=weather", errors],
    ["status=error&q=weather", errors],
    ["", named],
    ["q=weathe", named],
    ["status=error", both],
    // The filter key is taken after trimming but before case folding.
    ["status=error&q=weather", both],
  ];
  for (const [query, cursor] of mismatches) {
    const response = await api.send(`/v1/traces?limit=1&${query}&cursor=${cursor}`);
    assert.equal(response.status, 400, `${query} with another filter's cursor`);
    assert.equal(errorCode(response), "VALIDATION_ERROR");
    assert.match(
      (response.body as { error: { message: string } }).error.message,
      /different status or q/,
    );
  }

  // The same filters, including an equivalent q, carry on where they left off.
  assert.deepEqual(traceIds(await api.send(`/v1/traces?limit=1&status=error&cursor=${errors}`)), [T2]);
  assert.deepEqual(traceIds(await api.send(`/v1/traces?limit=1&q=%20weather&cursor=${named}`)), [T3]);
  assert.deepEqual(
    traceIds(await api.send(`/v1/traces?limit=1&q=Weather&status=error&cursor=${both}`)),
    [T2],
  );
  assert.deepEqual(traceIds(await api.send(`/v1/traces?limit=1&cursor=${unfiltered}`)), [T3]);
});

test("a version-1 cursor from before filters still pages the unfiltered list", async (t) => {
  const api = await startApi(t);
  await ingestTraces(api, { [T1]: 1, [T2]: 2, [T3]: 3 });
  const legacy = Buffer.from(
    JSON.stringify({ v: 1, t: "2026-01-01T00:00:03.000Z", id: T3 }),
  ).toString("base64url");

  assert.deepEqual(traceIds(await api.send(`/v1/traces?cursor=${legacy}`)), [T2, T1]);
  assert.equal((await api.send(`/v1/traces?status=ok&cursor=${legacy}`)).status, 400);
});

// ---------------------------------------------------------------------
// Cassettes
// ---------------------------------------------------------------------

/** A trace whose spans started out of sequence order, with null and absent payloads. */
function cassetteSpans(): Array<Record<string, unknown>> {
  return [
    span({ sequence: 0, input: { question: "umbrella?" }, output: null }),
    // Same start time as the next one: only the sequence orders them.
    span({
      spanId: "00f067aa0ba902c2",
      parentSpanId: "00f067aa0ba902b7",
      name: "second",
      kind: "tool",
      sequence: 2,
      startTime: "2026-01-01T00:00:01.000Z",
      endTime: "2026-01-01T00:00:01.500Z",
      input: null,
    }),
    span({
      spanId: "00f067aa0ba902c1",
      parentSpanId: "00f067aa0ba902b7",
      name: "first",
      kind: "llm",
      sequence: 1,
      startTime: "2026-01-01T00:00:01.000Z",
      endTime: "2026-01-01T00:00:01.200Z",
      model: "gpt-4o-mini",
      provider: "openai",
      inputTokens: 12,
      outputTokens: 3,
      costUsd: 0.0001,
      attributes: { "gen_ai.response.id": "chatcmpl-1" },
    }),
    span({
      spanId: "00f067aa0ba902c3",
      parentSpanId: "00f067aa0ba902b7",
      name: "failing",
      kind: "tool",
      status: "error",
      sequence: 3,
      startTime: "2026-01-01T00:00:00.500Z",
      endTime: "2026-01-01T00:00:00.600Z",
      error: { type: "TimeoutError", message: "timed out", stack: "TimeoutError: timed out" },
    }),
  ];
}

test("GET /v1/traces/:traceId/cassette needs a key", async (t) => {
  const api = await startApi(t);
  await api.postSpans({ spans: cassetteSpans() });

  const response = await api.send(`/v1/traces/${TRACE_ID}/cassette`, { key: null });

  assert.equal(response.status, 401);
  assert.equal(errorCode(response), "UNAUTHORIZED");
});

test("a cassette lists the spans by sequence, keeping null apart from not recorded", async (t) => {
  const api = await startApi(t);
  await api.postSpans({ spans: cassetteSpans() });

  const response = await api.send(`/v1/traces/${TRACE_ID}/cassette`);

  assert.equal(response.status, 200);
  const cassette = response.body as {
    format: string;
    version: number;
    exportedAt: string;
    trace: Record<string, unknown>;
    spans: Array<Record<string, unknown>>;
  };
  assert.equal(cassette.format, "reincarn8.cassette");
  assert.equal(cassette.version, 1);
  assert.equal(cassette.exportedAt, "2026-06-01T12:00:00.000Z");
  assert.deepEqual(cassette.trace, {
    traceId: TRACE_ID,
    name: "agent",
    status: "ok",
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: "2026-01-01T00:00:03.000Z",
    durationMs: 3000,
    spanCount: 4,
  });
  assert.deepEqual(
    cassette.spans.map((entry) => [entry.sequence, entry.name]),
    [
      [0, "agent"],
      [1, "first"],
      [2, "second"],
      [3, "failing"],
    ],
  );

  const [root, first, second, failing] = cassette.spans;
  // Recorded as null: present. Not recorded: absent.
  assert.equal(Object.prototype.hasOwnProperty.call(root, "output"), true);
  assert.equal(root?.output, null);
  assert.equal(Object.prototype.hasOwnProperty.call(second, "input"), true);
  assert.equal(second?.input, null);
  assert.equal(Object.prototype.hasOwnProperty.call(second, "output"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(first, "input"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(first, "error"), false);

  assert.deepEqual(first, {
    spanId: "00f067aa0ba902c1",
    parentSpanId: "00f067aa0ba902b7",
    name: "first",
    kind: "llm",
    sequence: 1,
    startTime: "2026-01-01T00:00:01.000Z",
    endTime: "2026-01-01T00:00:01.200Z",
    status: "ok",
    attributes: { "gen_ai.response.id": "chatcmpl-1" },
    model: "gpt-4o-mini",
    provider: "openai",
    usage: { inputTokens: 12, outputTokens: 3, costUsd: 0.0001 },
  });
  assert.deepEqual(failing?.error, { type: "TimeoutError", message: "timed out", stack: "TimeoutError: timed out" });
  assert.deepEqual(root?.usage, { inputTokens: null, outputTokens: null, costUsd: null });
});

test("another project's trace, an unknown trace and a malformed id are all a 404", async (t) => {
  const api = await startApi(t);
  await api.postSpans({ spans: cassetteSpans() });

  for (const [path, key] of [
    [`/v1/traces/${TRACE_ID}/cassette`, KEY_B.key],
    [`/v1/traces/${"e".repeat(32)}/cassette`, KEY_A.key],
    ["/v1/traces/not-a-trace/cassette", KEY_A.key],
  ] as const) {
    const response = await api.send(path, { key });
    assert.equal(response.status, 404, path);
    assert.equal(errorCode(response), "NOT_FOUND", path);
  }
});

test("a trace whose root has not arrived is a 409 trace_incomplete", async (t) => {
  const api = await startApi(t);
  const [, child] = cassetteSpans();
  await api.postSpans({ spans: [child] });

  const response = await api.send(`/v1/traces/${TRACE_ID}/cassette`);

  assert.equal(response.status, 409);
  assert.equal(errorCode(response), "trace_incomplete");
  assert.equal((response.body as { error: { details?: unknown } }).error.details, undefined);
});

test("a trace with unnumbered spans is a 409 not_replayable listing up to 20 of them", async (t) => {
  const api = await startApi(t);
  const children = Array.from({ length: 25 }, (_unused, index) =>
    span({
      spanId: (0x1000 + index).toString(16).padStart(16, "0"),
      parentSpanId: "00f067aa0ba902b7",
      name: `step ${index}`,
      kind: "function",
      startTime: "2026-01-01T00:00:01.000Z",
      endTime: "2026-01-01T00:00:01.000Z",
    }),
  );
  await api.postSpans({ spans: [span({ sequence: 0 }), ...children] });

  const response = await api.send(`/v1/traces/${TRACE_ID}/cassette`);

  assert.equal(response.status, 409);
  assert.equal(errorCode(response), "not_replayable");
  const { error } = response.body as { error: { message: string; details: Array<{ spanId: string }> } };
  assert.match(error.message, /25 of its spans have no sequence/);
  assert.equal(error.details.length, 20);
  for (const detail of error.details) {
    assert.deepEqual(Object.keys(detail), ["spanId"]);
    assert.match(detail.spanId, /^[0-9a-f]{16}$/);
  }
});

// ---------------------------------------------------------------------
// Replay lineage, ?replayOf= and GET /v1/diff
// ---------------------------------------------------------------------

const SOURCE = "5".repeat(32);
const OTHER_SOURCE = "6".repeat(32);
const FROM_SPAN = "00f067aa0ba902b9";

/** A one-span replay of `source` started at `second`, its root carrying the lineage attributes. */
function replayRoot(traceId: string, second: number, attributes: Record<string, unknown>) {
  const startTime = `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
  return span({ traceId, spanId: "00f067aa0ba90200", startTime, endTime: startTime, attributes });
}

function lineage(source: string, fromSpan = FROM_SPAN): Record<string, unknown> {
  return {
    "reincarn8.replay.source_trace_id": source,
    "reincarn8.replay.from_span_id": fromSpan,
    "reincarn8.replay.mode": "live",
  };
}

test("a replay's root attributes become replayOf; malformed ones are kept but ignored", async (t) => {
  const api = await startApi(t);
  const response = await api.postSpans({
    spans: [
      replayRoot(T1, 1, lineage(SOURCE)),
      replayRoot(T2, 2, lineage("NOT-A-TRACE-ID")),
      replayRoot(T3, 3, lineage(SOURCE, "short")),
      replayRoot(T4, 4, { "reincarn8.replay.source_trace_id": SOURCE }),
      replayRoot(T5, 5, lineage("AB".repeat(16))),
    ],
  });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { accepted: 5, duplicates: 0 });

  const detail = (await api.send(`/v1/traces/${T1}`)).body as { trace: { replayOf: unknown } };
  assert.deepEqual(detail.trace.replayOf, { traceId: SOURCE, spanId: FROM_SPAN });

  const list = (await api.send("/v1/traces")).body as { traces: Array<{ traceId: string; replayOf: unknown }> };
  assert.deepEqual(
    list.traces.map((trace) => [trace.traceId, trace.replayOf]),
    [
      [T5, null],
      [T4, null],
      [T3, null],
      [T2, null],
      [T1, { traceId: SOURCE, spanId: FROM_SPAN }],
    ],
  );

  const kept = (await api.send(`/v1/traces/${T2}/spans/00f067aa0ba90200`)).body as {
    span: { attributes: Record<string, unknown> };
  };
  assert.equal(kept.span.attributes["reincarn8.replay.source_trace_id"], "NOT-A-TRACE-ID");
});

test("replayOf= lists only replays of that trace, and its cursor is bound to it", async (t) => {
  const api = await startApi(t);
  await api.postSpans({
    spans: [
      replayRoot(T1, 1, lineage(SOURCE)),
      replayRoot(T2, 2, lineage(OTHER_SOURCE)),
      replayRoot(T3, 3, lineage(SOURCE)),
      replayRoot(T4, 4, {}),
      replayRoot(T7, 7, lineage(SOURCE)),
    ],
  });

  assert.deepEqual(traceIds(await api.send(`/v1/traces?replayOf=${SOURCE}`)), [T7, T3, T1]);
  assert.deepEqual(traceIds(await api.send(`/v1/traces?replayOf=${OTHER_SOURCE}`)), [T2]);
  assert.deepEqual(traceIds(await api.send(`/v1/traces?replayOf=${"9".repeat(32)}`)), []);
  // Empty means no filter, like status= and q=.
  assert.equal(traceIds(await api.send("/v1/traces?replayOf=")).length, 5);

  const first = (await api.send(`/v1/traces?limit=2&replayOf=${SOURCE}`)).body as TracePageBody;
  assert.deepEqual(first.traces.map((trace) => trace.traceId), [T7, T3]);
  const cursor = first.nextCursor ?? "";
  assert.deepEqual(traceIds(await api.send(`/v1/traces?limit=2&replayOf=${SOURCE}&cursor=${cursor}`)), [T1]);

  for (const query of ["", `replayOf=${OTHER_SOURCE}`, `replayOf=${SOURCE}&status=ok`]) {
    const response = await api.send(`/v1/traces?limit=2&${query}&cursor=${cursor}`);
    assert.equal(response.status, 400, query);
    assert.match((response.body as { error: { message: string } }).error.message, /replayOf/);
  }
  // A cursor from the unfiltered list does not page a replayOf list either.
  const unfiltered = ((await api.send("/v1/traces?limit=1")).body as TracePageBody).nextCursor ?? "";
  assert.equal((await api.send(`/v1/traces?replayOf=${SOURCE}&cursor=${unfiltered}`)).status, 400);
});

test("replayOf= must be a trace id", async (t) => {
  const api = await startApi(t);

  for (const bad of ["xyz", "AB".repeat(16), `${SOURCE}0`, "0".repeat(31)]) {
    const response = await api.send(`/v1/traces?replayOf=${bad}`);
    assert.equal(response.status, 400, bad);
    assert.equal(errorCode(response), "VALIDATION_ERROR");
  }
  assert.equal((await api.send(`/v1/traces?replayOf=${SOURCE}&replayOf=${SOURCE}`)).status, 400);
});

interface DiffBody {
  relation: string;
  base: { traceId: string };
  head: { traceId: string; replayOf: unknown };
  summary: { counts: Record<string, number>; firstDivergence: string | null; saved: unknown };
  rows: Array<{ key: string; depth: number; state: string; changes: string[]; base: unknown; head: unknown }>;
}

test("GET /v1/diff compares a replay with its source, payloads left out", async (t) => {
  const api = await startApi(t);
  const at = (second: number) => `2026-01-01T00:00:0${second}.000Z`;
  await api.postSpans({
    spans: [
      span({ traceId: SOURCE, spanId: "a000000000000001", startTime: at(0), endTime: at(5), output: { answer: 1 } }),
      span({
        traceId: SOURCE,
        spanId: "a000000000000002",
        parentSpanId: "a000000000000001",
        name: "chat",
        kind: "llm",
        startTime: at(1),
        endTime: at(2),
        input: { secret: "do not leak" },
        output: "hi",
        inputTokens: 10,
        costUsd: 0.001,
      }),
      span({
        traceId: SOURCE,
        spanId: "a000000000000003",
        parentSpanId: "a000000000000001",
        name: "get_weather",
        kind: "tool",
        status: "error",
        error: { type: "TimeoutError", message: "timed out" },
        startTime: at(2),
        endTime: at(3),
        input: { city: "Oslo" },
      }),
    ],
  });
  await api.postSpans({
    spans: [
      span({
        traceId: T1,
        spanId: "c000000000000001",
        startTime: at(0),
        endTime: at(4),
        output: { answer: 2 },
        attributes: { ...lineage(SOURCE, "a000000000000003"), "reincarn8.replay.source_span_id": "a000000000000001" },
      }),
      span({
        traceId: T1,
        spanId: "c000000000000002",
        parentSpanId: "c000000000000001",
        name: "chat",
        kind: "llm",
        startTime: at(1),
        endTime: at(1),
        input: { secret: "do not leak" },
        output: "hi",
        attributes: { "reincarn8.replay.mode": "cached", "reincarn8.replay.source_span_id": "a000000000000002" },
      }),
      span({
        traceId: T1,
        spanId: "c000000000000003",
        parentSpanId: "c000000000000001",
        name: "get_weather",
        kind: "tool",
        startTime: at(2),
        endTime: at(3),
        input: { city: "Oslo" },
        output: { tempC: 4 },
        attributes: { "reincarn8.replay.mode": "live", "reincarn8.replay.source_span_id": "a000000000000003" },
      }),
    ],
  });

  const response = await api.send(`/v1/diff?base=${SOURCE}&head=${T1}`);

  assert.equal(response.status, 200);
  const diff = response.body as DiffBody;
  assert.equal(diff.relation, "replay");
  assert.deepEqual(diff.head.replayOf, { traceId: SOURCE, spanId: "a000000000000003" });
  assert.deepEqual(
    diff.rows.map((row) => [row.key, row.depth, row.state, row.changes]),
    [
      ["a000000000000001:c000000000000001", 0, "changed", ["output"]],
      ["a000000000000002:c000000000000002", 1, "cached", []],
      ["a000000000000003:c000000000000003", 1, "changed", ["status", "error"]],
    ],
  );
  assert.equal(diff.summary.firstDivergence, "a000000000000003:c000000000000003");
  // The served chat recorded input tokens and cost, but no output tokens.
  assert.deepEqual(diff.summary.saved, {
    durationMs: 1000,
    inputTokens: 10,
    outputTokens: null,
    costUsd: 0.001,
    costSource: "reported",
  });
  const text = JSON.stringify(response.body);
  assert.equal(text.includes("do not leak"), false, "payloads are never in a diff");
  assert.equal(text.includes("Oslo"), false);

  // Swapped, it is no replay: aligned by path, nothing cached.
  const swapped = (await api.send(`/v1/diff?base=${T1}&head=${SOURCE}`)).body as DiffBody;
  assert.equal(swapped.relation, "unrelated");
  assert.equal(swapped.summary.saved, null);
  assert.deepEqual(swapped.rows.map((row) => row.state), ["changed", "same", "changed"]);
});

test("GET /v1/diff is a 404 for a trace this project does not have, another project's included", async (t) => {
  const api = await startApi(t);
  await api.postSpans({ spans: [span({ traceId: T1 })] });
  await api.postSpans({ spans: [span({ traceId: T2 })] }, KEY_B.key);

  for (const [base, head, missing] of [
    [T1, T2, T2],
    [T2, T1, T2],
    [T1, T3, T3],
    [T3, T1, T3],
  ] as const) {
    const response = await api.send(`/v1/diff?base=${base}&head=${head}`);
    assert.equal(response.status, 404, `${base} vs ${head}`);
    assert.equal(errorCode(response), "NOT_FOUND");
    assert.match((response.body as { error: { message: string } }).error.message, new RegExp(missing));
  }
  // The other project sees its own trace only.
  assert.equal((await api.send(`/v1/diff?base=${T2}&head=${T2}`, { key: KEY_B.key })).status, 200);
  assert.equal((await api.send(`/v1/diff?base=${T1}&head=${T1}`)).status, 200);
});

test("GET /v1/diff requires a key and two trace ids", async (t) => {
  const api = await startApi(t);

  assert.equal((await api.send(`/v1/diff?base=${T1}&head=${T2}`, { key: null })).status, 401);
  for (const query of ["", `base=${T1}`, `head=${T1}`, `base=${T1}&head=xyz`, `base=nope&head=${T1}`, `base=${T1}&head=${T2}&head=${T2}`]) {
    const response = await api.send(`/v1/diff?${query}`);
    assert.equal(response.status, 400, query);
    assert.equal(errorCode(response), "VALIDATION_ERROR");
  }
});
