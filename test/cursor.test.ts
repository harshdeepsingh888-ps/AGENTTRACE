import assert from "node:assert/strict";
import test from "node:test";

import { decodeCursor, encodeCursor } from "../src/modules/tracing/cursor";

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const POSITION = { startTime: "2026-01-01T12:34:56.789Z", traceId: TRACE_ID };

function encodeRaw(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

test("a cursor round-trips its position exactly", () => {
  assert.deepEqual(decodeCursor(encodeCursor(POSITION)), POSITION);
  assert.deepEqual(
    decodeCursor(encodeCursor({ startTime: "1970-01-01T00:00:00.000Z", traceId: TRACE_ID })),
    { startTime: "1970-01-01T00:00:00.000Z", traceId: TRACE_ID },
  );
});

test("a cursor is opaque and URL-safe", () => {
  const cursor = encodeCursor(POSITION);

  assert.match(cursor, /^[A-Za-z0-9_-]+$/);
  assert.equal(cursor.includes(TRACE_ID), false);
  assert.equal(cursor.includes("2026"), false);
});

test("garbage, truncated or padded cursors decode to null", () => {
  const cursor = encodeCursor(POSITION);

  for (const value of [
    "",
    "!!!",
    "abc",
    cursor.slice(0, -4),
    `${cursor}x`,
    `${cursor}=`,
    cursor.replace(/[A-Za-z]/, (letter) => (letter === "A" ? "B" : "A")),
    "a".repeat(257),
  ]) {
    assert.equal(decodeCursor(value), null, value);
  }
});

test("well-encoded cursors with the wrong content decode to null", () => {
  const cases: unknown[] = [
    null,
    [POSITION],
    "cursor",
    { t: POSITION.startTime, id: TRACE_ID },
    { v: 2, t: POSITION.startTime, id: TRACE_ID },
    { v: "1", t: POSITION.startTime, id: TRACE_ID },
    { v: 1, t: POSITION.startTime },
    { v: 1, id: TRACE_ID },
    { v: 1, t: 1_767_271_296_789, id: TRACE_ID },
    // Not exactly the toISOString form.
    { v: 1, t: "2026-01-01T12:34:56Z", id: TRACE_ID },
    { v: 1, t: "2026-01-01T12:34:56.789+00:00", id: TRACE_ID },
    // Calendar-invalid: Date.parse would roll it over to March 2.
    { v: 1, t: "2026-02-30T00:00:00.000Z", id: TRACE_ID },
    { v: 1, t: POSITION.startTime, id: TRACE_ID.toUpperCase() },
    { v: 1, t: POSITION.startTime, id: TRACE_ID.slice(1) },
    { v: 1, t: POSITION.startTime, id: 42 },
  ];

  for (const value of cases) {
    assert.equal(decodeCursor(encodeRaw(value)), null, JSON.stringify(value));
  }
});
