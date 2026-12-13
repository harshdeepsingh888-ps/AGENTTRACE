import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { decodeCursor, encodeCursor, traceFilterKey } from "../src/modules/tracing/cursor";
import { NO_TRACE_FILTER } from "../src/modules/tracing/types";

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const POSITION = { startTime: "2026-01-01T12:34:56.789Z", traceId: TRACE_ID };

function encodeRaw(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

test("a cursor round-trips its position exactly", () => {
  assert.deepEqual(decodeCursor(encodeCursor(POSITION))?.position, POSITION);
  assert.deepEqual(
    decodeCursor(encodeCursor({ startTime: "1970-01-01T00:00:00.000Z", traceId: TRACE_ID }))
      ?.position,
    { startTime: "1970-01-01T00:00:00.000Z", traceId: TRACE_ID },
  );
});

test("a cursor carries the key of the filter it was issued for", () => {
  const filters = [
    NO_TRACE_FILTER,
    { status: "error" as const, nameContains: null },
    { status: "ok" as const, nameContains: null },
    { status: null, nameContains: "weather" },
    { status: "error" as const, nameContains: "weather" },
    { status: null, nameContains: "x".repeat(200) },
  ];
  const keys = filters.map(traceFilterKey);

  assert.equal(new Set(keys).size, filters.length, "every filter has its own key");
  filters.forEach((filter, index) => {
    const cursor = encodeCursor(POSITION, filter);
    assert.ok(cursor.length <= 256, "a long q does not make the cursor long");
    assert.deepEqual(decodeCursor(cursor), { position: POSITION, filterKey: keys[index] });
  });
  assert.equal(decodeCursor(encodeCursor(POSITION))?.filterKey, traceFilterKey(NO_TRACE_FILTER));
});

test("replayOf joins the filter key only when set, so earlier cursors keep their key", () => {
  const SOURCE = "a".repeat(32);
  const statusOnly = { status: "error" as const, nameContains: null };

  // The key a cursor issued before replayOf existed carries: two fields.
  const legacyKey = (status: string | null, q: string | null) =>
    createHash("sha256").update(JSON.stringify([status, q]), "utf8").digest("base64url").slice(0, 16);
  assert.equal(traceFilterKey(NO_TRACE_FILTER), legacyKey(null, null));
  assert.equal(traceFilterKey(statusOnly), legacyKey("error", null));
  assert.equal(traceFilterKey({ ...statusOnly, replayOf: null }), legacyKey("error", null));

  const keys = new Set([
    traceFilterKey(NO_TRACE_FILTER),
    traceFilterKey({ ...NO_TRACE_FILTER, replayOf: SOURCE }),
    traceFilterKey({ ...NO_TRACE_FILTER, replayOf: "b".repeat(32) }),
    traceFilterKey({ ...statusOnly, replayOf: SOURCE }),
  ]);
  assert.equal(keys.size, 4);
});

test("a version-1 cursor, from before filters existed, counts as unfiltered", () => {
  const legacy = encodeRaw({ v: 1, t: POSITION.startTime, id: TRACE_ID });

  assert.deepEqual(decodeCursor(legacy), {
    position: POSITION,
    filterKey: traceFilterKey(NO_TRACE_FILTER),
  });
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
    { v: 3, t: POSITION.startTime, id: TRACE_ID, f: "AAAAAAAAAAAAAAAA" },
    // Version 2 needs a well-formed filter key.
    { v: 2, t: POSITION.startTime, id: TRACE_ID },
    { v: 2, t: POSITION.startTime, id: TRACE_ID, f: 1 },
    { v: 2, t: POSITION.startTime, id: TRACE_ID, f: "short" },
    { v: 2, t: POSITION.startTime, id: TRACE_ID, f: "AAAAAAAAAAAAAAA+" },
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
