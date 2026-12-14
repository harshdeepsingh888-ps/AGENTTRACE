import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_REPORTED_ISSUES,
  MAX_SPANS_PER_BATCH,
  parseTimestamp,
  validateSpanBatch,
  type SpanIssue,
} from "../src/modules/tracing/span-validation";
import type { IngestSpan } from "../src/modules/tracing/types";

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN_ID = "00f067aa0ba902b7";

function validSpan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    traceId: TRACE_ID,
    spanId: SPAN_ID,
    name: "plan",
    kind: "agent",
    status: "ok",
    startTime: "2026-01-01T00:00:00.000Z",
    endTime: "2026-01-01T00:00:01.000Z",
    ...overrides,
  };
}

function acceptOne(span: Record<string, unknown>): IngestSpan {
  const result = validateSpanBatch({ spans: [span] });
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.ok ? result.spans[0] : assert.fail("unreachable");
}

function issuesFor(span: Record<string, unknown>): SpanIssue[] {
  const result = validateSpanBatch({ spans: [span] });
  assert.equal(result.ok, false, `expected rejection of ${JSON.stringify(span)}`);
  return result.ok ? [] : result.issues;
}

function assertRejects(span: Record<string, unknown>, field: string, message: RegExp): void {
  const issues = issuesFor(span);
  assert.ok(
    issues.some((issue) => issue.field === field && message.test(issue.message)),
    `expected an issue on ${field} matching ${message}, got ${JSON.stringify(issues)}`,
  );
}

// ---------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------

test("a minimal span is accepted and normalized with explicit defaults", () => {
  assert.deepEqual(acceptOne(validSpan()), {
    traceId: TRACE_ID,
    spanId: SPAN_ID,
    parentSpanId: null,
    name: "plan",
    kind: "agent",
    status: "ok",
    startTime: "2026-01-01T00:00:00.000Z",
    endTime: "2026-01-01T00:00:01.000Z",
    sequence: null,
    error: null,
    model: null,
    provider: null,
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    costSource: null,
    costNote: null,
    attributes: {},
  });
});

test("a full span keeps every field", () => {
  const span = acceptOne(
    validSpan({
      parentSpanId: "00f067aa0ba902b8",
      kind: "llm",
      status: "error",
      input: { messages: [{ role: "user", content: "hi" }] },
      output: "hello",
      error: { type: "RateLimit", message: "429", stack: "at call()", extra: "dropped" },
      model: "claude-opus-5-5",
      provider: "anthropic",
      inputTokens: 12,
      outputTokens: 0,
      costUsd: 0.00012,
      attributes: { temperature: 0.2, tags: ["a"] },
      sequence: 7,
    }),
  );

  assert.equal(span.parentSpanId, "00f067aa0ba902b8");
  assert.equal(span.sequence, 7);
  assert.deepEqual(span.input, { messages: [{ role: "user", content: "hi" }] });
  assert.equal(span.output, "hello");
  assert.deepEqual(span.error, { type: "RateLimit", message: "429", stack: "at call()" });
  assert.equal(span.model, "claude-opus-5-5");
  assert.equal(span.provider, "anthropic");
  assert.equal(span.inputTokens, 12);
  assert.equal(span.outputTokens, 0);
  assert.equal(span.costUsd, 0.00012);
  assert.deepEqual(span.attributes, { temperature: 0.2, tags: ["a"] });
});

test("costSource is the server's: a cost is reported, and a costSource in the request is not read", () => {
  assert.equal(acceptOne(validSpan({ costUsd: 0.25, costSource: "estimated" })).costSource, "reported");
  assert.equal(acceptOne(validSpan({ costUsd: 0 })).costSource, "reported");
  assert.equal(acceptOne(validSpan({ costSource: "reported" })).costSource, null);
  // costNote too: the estimator sets it.
  assert.equal(acceptOne(validSpan({ costNote: "unknown_model" })).costNote, null);
});

test("input and output: absent means not recorded, null is a recorded value", () => {
  const span = acceptOne(validSpan({ input: null }));

  assert.equal(Object.prototype.hasOwnProperty.call(span, "input"), true);
  assert.equal(span.input, null);
  assert.equal(Object.prototype.hasOwnProperty.call(span, "output"), false);
});

test("other optional fields treat null as omitted", () => {
  const span = acceptOne(
    validSpan({
      parentSpanId: null,
      error: null,
      model: null,
      provider: null,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      attributes: null,
      sequence: null,
    }),
  );

  assert.equal(span.parentSpanId, null);
  assert.equal(span.sequence, null);
  assert.equal(span.error, null);
  assert.deepEqual(span.attributes, {});
});

test("an error with an empty message is accepted, as thrown errors can have one", () => {
  const span = acceptOne(validSpan({ status: "error", error: { message: "" } }));

  assert.deepEqual(span.error, { message: "" });
});

// ---------------------------------------------------------------------
// Timestamps
// ---------------------------------------------------------------------

test("timestamps are normalized to UTC with millisecond precision", () => {
  const span = acceptOne(
    validSpan({
      startTime: "2026-01-01T05:30:00.123456789+05:30",
      endTime: "2026-01-01T00:00:00.5Z",
    }),
  );

  assert.equal(span.startTime, "2026-01-01T00:00:00.123Z");
  assert.equal(span.endTime, "2026-01-01T00:00:00.500Z");
});

test("parseTimestamp rejects what Postgres would reject or misread", () => {
  const invalid = [
    "2026-01-01T00:00:00", // no offset: would use the session time zone
    "2026-01-01 00:00:00Z",
    "2026-01-01t00:00:00z",
    "2026-02-30T00:00:00Z", // Date.parse rolls this over to March 2
    "2027-02-29T00:00:00Z",
    "2026-13-01T00:00:00Z",
    "2026-01-01T24:00:00Z",
    "2026-01-01T00:60:00Z",
    "2026-01-01T00:00:60Z",
    "2026-01-01T00:00:00+24:00",
    "1969-12-31T23:59:59Z",
    // In range locally, out of range once the offset is applied.
    "1970-01-01T00:30:00+01:00",
    "9999-12-31T23:30:00-01:00",
    "",
  ];

  for (const value of invalid) {
    assert.equal(parseTimestamp(value), null, value);
  }
  assert.equal(parseTimestamp(1_767_225_600_000), null);
  assert.equal(parseTimestamp("2028-02-29T00:00:00Z"), Date.UTC(2028, 1, 29));
  assert.equal(parseTimestamp("2026-01-01T00:00:00-01:30"), Date.UTC(2026, 0, 1, 1, 30));
  assert.equal(parseTimestamp("1970-01-01T00:00:00Z"), 0);
  assert.equal(
    parseTimestamp("9999-12-31T23:59:59.999Z"),
    Date.UTC(9999, 11, 31, 23, 59, 59, 999),
  );
});

test("the extreme accepted timestamps are stored as 4-digit-year ISO strings", () => {
  const span = acceptOne(
    validSpan({ startTime: "1970-01-01T01:00:00+01:00", endTime: "9999-12-31T22:59:59.999-01:00" }),
  );

  assert.equal(span.startTime, "1970-01-01T00:00:00.000Z");
  assert.equal(span.endTime, "9999-12-31T23:59:59.999Z");
});

test("an invalid timestamp is reported on its field", () => {
  assertRejects(validSpan({ startTime: "2026-02-30T00:00:00Z" }), "startTime", /RFC 3339/);
  assertRejects(validSpan({ endTime: 1_767_225_600_000 }), "endTime", /RFC 3339/);
});

test("endTime earlier than startTime is rejected; equal times are fine", () => {
  assertRejects(
    validSpan({ startTime: "2026-01-01T00:00:01Z", endTime: "2026-01-01T00:00:00Z" }),
    "endTime",
    /must not be earlier than startTime/,
  );
  acceptOne(validSpan({ startTime: "2026-01-01T00:00:01Z", endTime: "2026-01-01T00:00:01Z" }));
});

// ---------------------------------------------------------------------
// Ids, name, kind, status
// ---------------------------------------------------------------------

test("ids must be lowercase hex of the OpenTelemetry lengths and not all zeros", () => {
  assertRejects(validSpan({ traceId: TRACE_ID.toUpperCase() }), "traceId", /32 lowercase hex/);
  assertRejects(validSpan({ traceId: TRACE_ID.slice(1) }), "traceId", /32 lowercase hex/);
  assertRejects(validSpan({ traceId: "0".repeat(32) }), "traceId", /all zeros/);
  assertRejects(validSpan({ spanId: "00f067aa0ba902" }), "spanId", /16 lowercase hex/);
  assertRejects(validSpan({ spanId: 42 }), "spanId", /16 lowercase hex/);
  assertRejects(validSpan({ spanId: "0".repeat(16) }), "spanId", /all zeros/);
  assertRejects(validSpan({ parentSpanId: "xyz" }), "parentSpanId", /16 lowercase hex/);
  assertRejects(validSpan({ parentSpanId: SPAN_ID }), "parentSpanId", /must differ from spanId/);
});

test("name must be a non-empty string of at most 1024 characters", () => {
  assertRejects(validSpan({ name: "" }), "name", /non-empty string/);
  assertRejects(validSpan({ name: 7 }), "name", /non-empty string/);
  assertRejects(validSpan({ name: "x".repeat(1025) }), "name", /at most 1024/);
  acceptOne(validSpan({ name: "x".repeat(1024) }));
});

test("kind and status must be one of the allowed values", () => {
  assertRejects(validSpan({ kind: "chain" }), "kind", /agent, llm, tool, retrieval, function/);
  assertRejects(validSpan({ status: "unset" }), "status", /ok, error/);
});

// ---------------------------------------------------------------------
// error / status consistency
// ---------------------------------------------------------------------

test('status "error" requires an error object, and status "ok" forbids one', () => {
  assertRejects(validSpan({ status: "error" }), "error", /required when status is "error"/);
  assertRejects(
    validSpan({ status: "error", error: null }),
    "error",
    /required when status is "error"/,
  );
  assertRejects(
    validSpan({ status: "ok", error: { message: "x" } }),
    "error",
    /must be omitted when status is "ok"/,
  );
});

test("error fields are type-checked", () => {
  assertRejects(validSpan({ status: "error", error: "boom" }), "error", /JSON object/);
  assertRejects(validSpan({ status: "error", error: {} }), "error.message", /must be a string/);
  assertRejects(
    validSpan({ status: "error", error: { message: "x", type: "" } }),
    "error.type",
    /non-empty string/,
  );
  assertRejects(
    validSpan({ status: "error", error: { message: "x", stack: 1 } }),
    "error.stack",
    /must be a string/,
  );
});

// ---------------------------------------------------------------------
// LLM fields and attributes
// ---------------------------------------------------------------------

test("model and provider must be non-empty strings of at most 256 characters", () => {
  assertRejects(validSpan({ model: "" }), "model", /non-empty string/);
  assertRejects(validSpan({ provider: "p".repeat(257) }), "provider", /at most 256/);
});

test("token counts must be integers that fit the INTEGER column", () => {
  for (const value of [-1, 1.5, 2_147_483_648, "10"]) {
    assertRejects(validSpan({ inputTokens: value }), "inputTokens", /integer from 0 to 2147483647/);
  }
  assertRejects(validSpan({ outputTokens: -5 }), "outputTokens", /integer/);
  acceptOne(validSpan({ inputTokens: 2_147_483_647 }));
});

test("sequence must be an integer that fits the INTEGER column, from 0", () => {
  for (const value of [-1, 0.5, 2_147_483_648, "3", true, Number.NaN]) {
    assertRejects(validSpan({ sequence: value }), "sequence", /integer from 0 to 2147483647/);
  }
  assert.equal(acceptOne(validSpan({ sequence: 0 })).sequence, 0);
  assert.equal(acceptOne(validSpan({ sequence: 2_147_483_647 })).sequence, 2_147_483_647);
});

test("costUsd must be a non-negative number that fits NUMERIC(14, 8)", () => {
  for (const value of [-0.01, 1_000_000, "0.1"]) {
    assertRejects(validSpan({ costUsd: value }), "costUsd", /from 0 up to/);
  }
  acceptOne(validSpan({ costUsd: 999_999.99999999 }));
  acceptOne(validSpan({ costUsd: 0 }));
});

test("attributes must be a JSON object", () => {
  assertRejects(validSpan({ attributes: ["a"] }), "attributes", /JSON object/);
  assertRejects(validSpan({ attributes: "a" }), "attributes", /JSON object/);
});

test("text Postgres cannot store is reported with its path", () => {
  assertRejects(
    validSpan({ input: { messages: [{ content: "ok" }, { content: "bad\u0000byte" }] } }),
    "input.messages[1].content",
    /NUL character/,
  );
  assertRejects(validSpan({ output: "truncated \uD83D" }), "output", /unpaired UTF-16 surrogate/);
  assertRejects(validSpan({ attributes: { "key\uDC00": 1 } }), "attributes", /surrogate/);
  assertRejects(validSpan({ name: "a\u0000b" }), "name", /NUL character/);
  assertRejects(
    validSpan({ status: "error", error: { message: "x\u0000" } }),
    "error.message",
    /NUL/,
  );
  // A correctly paired surrogate (an emoji) is fine.
  acceptOne(validSpan({ input: "rocket 🚀" }));
});

// ---------------------------------------------------------------------
// Batches
// ---------------------------------------------------------------------

test("the body must be an object with 1 to 1000 spans", () => {
  const cases: Array<[unknown, RegExp]> = [
    [undefined, /"spans" array/],
    [[validSpan()], /"spans" array/],
    [{ spans: validSpan() }, /"spans" array/],
    [{ spans: [] }, /at least 1 span/],
    [{ spans: Array.from({ length: MAX_SPANS_PER_BATCH + 1 }, () => validSpan()) }, /at most 1000/],
  ];

  for (const [body, message] of cases) {
    const result = validateSpanBatch(body);
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.message, message);
  }
});

test("a batch of 1000 valid spans is accepted in order", () => {
  const spans = Array.from({ length: MAX_SPANS_PER_BATCH }, (_, index) =>
    validSpan({ spanId: (index + 1).toString(16).padStart(16, "0") }),
  );

  const result = validateSpanBatch({ spans });

  assert.equal(result.ok, true);
  assert.equal(result.ok ? result.spans.length : 0, 1000);
  assert.equal(result.ok ? result.spans[999]?.spanId : "", "00000000000003e8");
});

test("every problem in every span is reported, and the batch is rejected", () => {
  const result = validateSpanBatch({
    spans: [validSpan(), validSpan({ spanId: "bad", kind: "x" }), "not a span"],
  });

  assert.equal(result.ok, false);
  assert.deepEqual(result.ok ? [] : result.issues, [
    { index: 1, field: "spanId", message: "must be 16 lowercase hex characters" },
    { index: 1, field: "kind", message: "must be one of: agent, llm, tool, retrieval, function" },
    { index: 2, field: "span", message: "must be a JSON object" },
  ]);
  assert.match(result.ok ? "" : result.message, /no spans were stored: 3 problem\(s\) in 2 span\(s\)/);
});

test("a batch that repeats a (traceId, spanId) pair is rejected at the repeat", () => {
  const otherTrace = "a".repeat(32);
  const result = validateSpanBatch({
    spans: [validSpan(), validSpan({ traceId: otherTrace }), validSpan({ name: "again" })],
  });

  assert.equal(result.ok, false);
  assert.deepEqual(result.ok ? [] : result.issues, [
    {
      index: 2,
      field: "spanId",
      message: "repeats the traceId and spanId of the span at index 0",
    },
  ]);
});

test("at most 100 issues are listed, but the message counts all of them", () => {
  const spans = Array.from({ length: 150 }, (_, index) =>
    validSpan({ spanId: (index + 1).toString(16).padStart(16, "0"), kind: "bad" }),
  );

  const result = validateSpanBatch({ spans });

  assert.equal(result.ok, false);
  assert.equal(result.ok ? 0 : result.issues.length, MAX_REPORTED_ISSUES);
  assert.match(
    result.ok ? "" : result.message,
    /150 problem\(s\) in 150 span\(s\); the first 100 are listed/,
  );
});
