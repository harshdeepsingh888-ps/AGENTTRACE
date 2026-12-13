import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { canonicalJson, canonicalSha256 } from "../src/canonical";

import {
  clampCostUsd,
  clampLabel,
  clampText,
  clampTokenCount,
  describeError,
  legacyBinaryValue,
  MAX_COST_USD,
  MAX_INT4,
  prefixWithinJsonBytes,
  sanitizeText,
  serializePayload,
  toJsonValue,
  TRUNCATED_HASH_LIMIT_FACTOR,
  TRUNCATED_KEY,
  TRUNCATED_SHA256_KEY,
} from "../src/serialize";
import type { JsonObject, JsonValue } from "../src/types";

const MiB = 1024 * 1024;

function json(value: unknown): JsonValue | undefined {
  return serializePayload(value, MiB)?.value;
}

function utf8Bytes(value: JsonValue): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

const LONE_HIGH = "\uD83D";
const LONE_LOW = "\uDE00";
const EMOJI = "😀";

// ---------------------------------------------------------------------
// Value rules
// ---------------------------------------------------------------------

test("undefined: a top-level undefined is omitted, a key is dropped, an array slot is null", () => {
  assert.equal(serializePayload(undefined, MiB), undefined);
  assert.deepEqual(json({ a: undefined, b: 1 }), { b: 1 });
  assert.deepEqual(json([undefined, 1]), [null, 1]);
});

test("BigInt becomes a string, losing no digits", () => {
  assert.equal(json(12345678901234567890123n), "12345678901234567890123");
  assert.deepEqual(json({ id: -5n }), { id: "-5" });
});

test("Date becomes an ISO string; an invalid Date becomes null", () => {
  assert.equal(json(new Date(Date.UTC(2026, 4, 1, 8, 30))), "2026-05-01T08:30:00.000Z");
  assert.equal(json(new Date(Number.NaN)), null);
});

test("Map becomes an object and Set an array, recursively", () => {
  const value = new Map<unknown, unknown>([
    ["a", new Set([1, 2, new Map([["deep", true]])])],
    [7, "seven"],
  ]);

  assert.deepEqual(json(value), { a: [1, 2, { deep: true }], "7": "seven" });
});

test("Error becomes { name, message }, nested or not", () => {
  assert.deepEqual(json(new TypeError("bad input")), { name: "TypeError", message: "bad input" });
  assert.deepEqual(json({ cause: new RangeError("too big") }), {
    cause: { name: "RangeError", message: "too big" },
  });
});

test("functions and symbols are dropped: keys omitted, array slots null, symbol keys ignored", () => {
  const value = { fn: () => 1, sym: Symbol("s"), [Symbol("key")]: 1, kept: "yes" };

  assert.deepEqual(json(value), { kept: "yes" });
  assert.deepEqual(json([() => 1, Symbol("s")]), [null, null]);
  assert.equal(serializePayload(() => 1, MiB), undefined);
  assert.equal(serializePayload(Symbol("s"), MiB), undefined);
});

test('circular references become "[Circular]"; an object shared without a cycle is kept', () => {
  const node: Record<string, unknown> = { name: "root" };
  node.self = node;
  node.children = [{ parent: node }];
  const shared = { v: 1 };

  assert.deepEqual(json(node), {
    name: "root",
    self: "[Circular]",
    children: [{ parent: "[Circular]" }],
  });
  assert.deepEqual(json({ a: shared, b: shared, list: [shared, shared] }), {
    a: { v: 1 },
    b: { v: 1 },
    list: [{ v: 1 }, { v: 1 }],
  });
});

test('Buffers, typed arrays and ArrayBuffers become "[Binary N bytes sha256:...]"', () => {
  const zeros = (n: number) => `[Binary ${n} bytes sha256:${createHash("sha256").update(Buffer.alloc(n)).digest("hex")}]`;
  assert.equal(
    json(Buffer.from("hello")),
    "[Binary 5 bytes sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824]",
  );
  assert.equal(json(new Uint16Array(4)), zeros(8));
  assert.equal(json(new ArrayBuffer(3)), zeros(3));
  assert.equal(json(new DataView(new ArrayBuffer(10), 2, 4)), zeros(4));
  assert.deepEqual(json({ image: Buffer.alloc(1024) }), { image: zeros(1024) });
  // A view hashes its own bytes, not the whole buffer under it.
  const whole = Buffer.from("xxhelloxx");
  assert.equal(json(whole.subarray(2, 7)), json(Buffer.from("hello")));
});

test("two binaries of the same length are recorded differently", () => {
  assert.notEqual(json(Buffer.from("abcd")), json(Buffer.from("abce")));
});

test("legacyBinaryValue cuts binary markers back to the form recorded before hashes", () => {
  const value = toJsonValue({ image: Buffer.from("hello"), note: "[Binary 5 bytes]", list: [new Uint8Array(2)] });
  assert.deepEqual(legacyBinaryValue(value as JsonValue), {
    image: "[Binary 5 bytes]",
    note: "[Binary 5 bytes]",
    list: ["[Binary 2 bytes]"],
  });
  assert.equal(legacyBinaryValue({ text: "no binary here" }), undefined);
});

test("NUL characters and lone surrogates become U+FFFD, in values and in keys", () => {
  const value = {
    [`key\u0000`]: `a\u0000b`,
    high: `x${LONE_HIGH}`,
    low: `${LONE_LOW}y`,
    pair: `ok ${EMOJI}`,
  };

  assert.deepEqual(json(value), {
    "key�": "a�b",
    high: "x�",
    low: "�y",
    pair: `ok ${EMOJI}`,
  });
  assert.deepEqual(json(new Map([[`k${LONE_LOW}`, 1]])), { "k�": 1 });
  assert.equal(sanitizeText(`${LONE_LOW}${LONE_HIGH}`), "��");
});

test("NaN and Infinity become null, -0 becomes 0, boxed primitives are unboxed", () => {
  assert.deepEqual(json([Number.NaN, Number.POSITIVE_INFINITY, -0, 1.5]), [null, null, 0, 1.5]);
  assert.deepEqual(json([Object("s"), Object(2), Object(false)]), ["s", 2, false]);
});

test("toJSON is honored; one that throws gives a marker instead of an exception", () => {
  assert.equal(json(new URL("https://example.com/a?b=1")), "https://example.com/a?b=1");
  assert.deepEqual(json({ money: { toJSON: () => ({ amount: "1.10" }) } }), {
    money: { amount: "1.10" },
  });
  assert.deepEqual(
    json({
      broken: {
        toJSON() {
          throw new Error("no");
        },
      },
    }),
    { broken: "[Unserializable]" },
  );
});

test("a throwing getter reads as missing, and a hostile Proxy gives a marker", () => {
  const withGetter = {
    ok: 1,
    get bad(): never {
      throw new Error("getter");
    },
  };
  const proxy = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error("trap");
      },
    },
  );

  assert.deepEqual(json(withGetter), { ok: 1 });
  assert.deepEqual(json({ proxy }), { proxy: "[Unserializable]" });
});

test("sparse arrays read holes as null; class instances keep their own fields", () => {
  class Point {
    constructor(
      readonly x: number,
      readonly y: number,
    ) {}
    get length(): number {
      return Math.hypot(this.x, this.y);
    }
  }
  // eslint-disable-next-line no-sparse-arrays
  assert.deepEqual(json([1, , 3]), [1, null, 3]);
  assert.deepEqual(json(new Point(3, 4)), { x: 3, y: 4 });
});

test("deep nesting is cut at 64 levels, without overflowing the stack", () => {
  let deep: Record<string, unknown> = { leaf: true };
  for (let level = 0; level < 10_000; level += 1) {
    deep = { next: deep };
  }

  const result = json(deep);
  let depth = 0;
  let cursor: JsonValue | undefined = result;
  while (typeof cursor === "object" && cursor !== null && !Array.isArray(cursor)) {
    cursor = (cursor as JsonObject).next;
    depth += 1;
  }
  assert.equal(depth, 64);
  assert.equal(cursor, "[Too deep]");
});

// ---------------------------------------------------------------------
// Size limit
// ---------------------------------------------------------------------

function assertTruncated(value: JsonValue | undefined, maxBytes: number, expectedPreviewStart: string) {
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value));
  const marker = value as JsonObject;
  assert.equal(marker[TRUNCATED_KEY], true);
  assert.equal(marker.limitBytes, maxBytes);
  assert.equal(typeof marker.preview, "string");
  const preview = marker.preview as string;
  assert.ok(preview.startsWith(expectedPreviewStart), preview.slice(0, 40));
  assert.ok(preview.endsWith("…"));
  assert.ok(utf8Bytes(marker) <= maxBytes, `${utf8Bytes(marker)} > ${maxBytes}`);
  // The preview should use most of the room, not just a token amount.
  assert.ok(utf8Bytes(marker) > maxBytes - 16, `${utf8Bytes(marker)} uses too little of ${maxBytes}`);
  return preview;
}

test("a payload over maxPayloadBytes becomes a clearly marked preview within the limit", () => {
  const big = "a".repeat(5 * MiB);

  const payload = serializePayload(big, MiB);
  assert.equal(payload?.truncated, true);
  assertTruncated(payload?.value, MiB, "aaaa");

  const nested = serializePayload({ messages: [{ role: "user", content: big }] }, 4096);
  assert.equal(nested?.truncated, true);
  assertTruncated(nested?.value, 4096, '{"messages":[{"role":"user","content":"aaa');
});

test("the limit is measured in UTF-8 bytes of the escaped JSON", () => {
  const limit = 2048;
  // Quotes and control characters grow when escaped: 2 and 6 bytes each.
  assertTruncated(serializePayload('"'.repeat(2000), limit)?.value, limit, '""""');
  assertTruncated(serializePayload("\u0001".repeat(1000), limit)?.value, limit, "\u0001");
  // Three bytes per character in UTF-8, one code unit in JavaScript.
  assertTruncated(serializePayload("€".repeat(1000), limit)?.value, limit, "€€€");
});

test("truncation never splits a surrogate pair", () => {
  for (let offset = 0; offset < 4; offset += 1) {
    const text = "x".repeat(offset) + EMOJI.repeat(2000);
    const preview = assertTruncated(serializePayload(text, 2048)?.value, 2048, "x".repeat(offset));
    assert.equal(sanitizeText(preview), preview, `offset ${offset} left a lone surrogate`);
  }
  assert.equal(prefixWithinJsonBytes(EMOJI.repeat(3), 7), EMOJI);
  assert.equal(prefixWithinJsonBytes(EMOJI.repeat(3), 8), EMOJI + EMOJI);
});

test("a payload exactly at the limit is kept; one byte more is truncated", () => {
  const limit = 2048;
  const exact = "b".repeat(limit - 2);

  assert.deepEqual(serializePayload(exact, limit), { value: exact, truncated: false });
  assert.equal(serializePayload(`${exact}b`, limit)?.truncated, true);
});

test("a huge array is not fully converted before truncating", () => {
  const huge = Array.from({ length: 2_000_000 }, (_, index) => ({ index }));
  const started = performance.now();

  const payload = serializePayload(huge, 4096);

  assert.equal(payload?.truncated, true);
  assertTruncated(payload?.value, 4096, '[{"index":0},{"index":1}');
  assert.ok(performance.now() - started < 1000, "truncation should stop early");
});

// ---------------------------------------------------------------------
// Clamps
// ---------------------------------------------------------------------

test("clampText keeps at most maxLength code units, marks the cut, and splits no pair", () => {
  assert.equal(clampText("short", 1024), "short");

  const long = clampText("n".repeat(2000), 1024);
  assert.equal(long.length, 1024);
  assert.ok(long.endsWith("…"));

  const emojis = clampText(EMOJI.repeat(600), 1024);
  assert.ok(emojis.length <= 1024);
  assert.equal(sanitizeText(emojis), emojis);
  assert.equal(clampText(`a\u0000b`, 10), "a�b");
});

test("clampLabel: model and provider are 1 to 256 characters or omitted", () => {
  assert.equal(clampLabel(""), undefined);
  assert.equal(clampLabel(42), undefined);
  assert.equal(clampLabel("gpt-x"), "gpt-x");
  assert.equal(clampLabel("m".repeat(300))?.length, 256);
});

test("token counts are clamped to the INTEGER range and rounded; junk is omitted", () => {
  assert.equal(clampTokenCount(12), 12);
  assert.equal(clampTokenCount(1.6), 2);
  assert.equal(clampTokenCount(-5), 0);
  assert.equal(clampTokenCount(3e9), MAX_INT4);
  assert.equal(clampTokenCount(Number.NaN), undefined);
  assert.equal(clampTokenCount("10"), undefined);
});

test("costUsd is clamped to 0 up to (not including) 1,000,000; junk is omitted", () => {
  assert.equal(clampCostUsd(0.0012), 0.0012);
  assert.equal(clampCostUsd(-1), 0);
  assert.equal(clampCostUsd(2e6), MAX_COST_USD);
  assert.ok(MAX_COST_USD < 1_000_000);
  assert.equal(clampCostUsd(Number.POSITIVE_INFINITY), undefined);
  assert.equal(clampCostUsd("1"), undefined);
});

// ---------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------

test("describeError takes an Error's name, message and stack", () => {
  const error = new TypeError("bad");

  const described = describeError(error);
  assert.equal(described.type, "TypeError");
  assert.equal(described.message, "bad");
  assert.match(described.stack ?? "", /TypeError: bad/);
});

test("describeError takes the class name when the name is the inherited Error", () => {
  // Like openai's APIError subclasses, which leave name as "Error".
  class BadRequestError extends Error {}
  class NamedError extends Error {
    override name = "CustomName";
  }

  assert.equal(describeError(new BadRequestError("400 bad")).type, "BadRequestError");
  assert.equal(describeError(new NamedError("x")).type, "CustomName");
  assert.equal(describeError(new Error("plain")).type, "Error");
  assert.equal(describeError({ name: "Error", message: "object" }).type, "Error");
});

test("describeError handles thrown non-Errors without a type", () => {
  assert.deepEqual(describeError(null), { message: "null" });
  assert.deepEqual(describeError(undefined), { message: "undefined" });
  assert.deepEqual(describeError("plain"), { message: "plain" });
  assert.deepEqual(describeError(42), { message: "42" });
  assert.deepEqual(describeError({ code: "E_FAIL", detail: 1n }), {
    message: '{"code":"E_FAIL","detail":"1"}',
  });
  assert.deepEqual(describeError(Symbol("s")), { message: "Symbol(s)" });
});

test("describeError survives hostile errors and keeps every field storable", () => {
  const hostile = {
    get name(): never {
      throw new Error("name getter");
    },
    get message(): never {
      throw new Error("message getter");
    },
    toString(): never {
      throw new Error("toString");
    },
  };
  const described = describeError(hostile);
  assert.equal(typeof described.message, "string");
  assert.equal(described.type, undefined);

  const empty = new Error("x");
  empty.name = "";
  assert.equal(describeError(empty).type, undefined);

  const long = new Error(`m\u0000${"e".repeat(100_000)}`);
  long.name = "N".repeat(300);
  const clamped = describeError(long);
  assert.equal(clamped.type?.length, 256);
  assert.ok(clamped.message.length <= 32 * 1024);
  assert.ok(clamped.message.startsWith("m�"));
});

test("toJsonValue converts without a size limit by default", () => {
  assert.deepEqual(toJsonValue({ a: [1n, new Date(0)] }), { a: ["1", "1970-01-01T00:00:00.000Z"] });
});

// ---------------------------------------------------------------------
// Canonical JSON and the truncation marker's sha256
// ---------------------------------------------------------------------

test("canonical JSON sorts keys at every depth and writes values as JSON.stringify does", () => {
  const value: JsonValue = { b: [3, { z: 1, a: null }], a: "é\u0000😀", c: 1.0, d: -0, e: 1e21, f: 0.1 };
  assert.equal(canonicalJson(value), '{"a":"é\\u0000😀","b":[3,{"a":null,"z":1}],"c":1,"d":0,"e":1e+21,"f":0.1}');
  const reordered: JsonValue = { f: 0.1, e: 1e21, d: 0, c: 1, a: "é\u0000😀", b: [3, { a: null, z: 1 }] };
  assert.equal(canonicalSha256(reordered), canonicalSha256(value));
  // Through a JSON round trip, as storage does, the hash holds.
  assert.equal(canonicalSha256(JSON.parse(JSON.stringify(value)) as JsonValue), canonicalSha256(value));
  assert.equal(
    canonicalSha256(value),
    createHash("sha256").update(canonicalJson(value), "utf8").digest("hex"),
  );
});

test("canonicalSha256 streams a large value to the same hash as its whole text", () => {
  const value: JsonValue = Array.from({ length: 20_000 }, (_, index) => ({ index, text: "😀".repeat(index % 7) }));
  assert.equal(
    canonicalSha256(value),
    createHash("sha256").update(canonicalJson(value), "utf8").digest("hex"),
  );
});

test("a truncation marker carries the sha256 of the whole value, whatever its key order", () => {
  const big = { text: "x".repeat(10_000), nested: { b: 2, a: [1.5, "é"] } };
  const payload = serializePayload(big, 4096);
  assert.ok(payload?.truncated);
  assertTruncated(payload.value, 4096, "");
  const marker = payload.value as JsonObject;
  const whole = toJsonValue(big);
  assert.ok(whole !== undefined);
  assert.equal(marker[TRUNCATED_SHA256_KEY], canonicalSha256(whole));

  const reordered = { nested: { a: [1.5, "é"], b: 2 }, text: "x".repeat(10_000) };
  assert.equal((serializePayload(reordered, 4096)?.value as JsonObject)[TRUNCATED_SHA256_KEY], marker[TRUNCATED_SHA256_KEY]);
  const changed = { ...big, text: `${"x".repeat(9999)}y` };
  assert.notEqual((serializePayload(changed, 4096)?.value as JsonObject)[TRUNCATED_SHA256_KEY], marker[TRUNCATED_SHA256_KEY]);

  // A long string alone is hashed as the whole string.
  const text = "é".repeat(5000);
  assert.equal((serializePayload(text, 1024)?.value as JsonObject)[TRUNCATED_SHA256_KEY], canonicalSha256(text));
});

test("a value too large to hash quickly is truncated without a sha256", () => {
  const maxBytes = 1024;
  const huge = { text: "x".repeat(maxBytes * TRUNCATED_HASH_LIMIT_FACTOR + 10) };
  const payload = serializePayload(huge, maxBytes);
  assert.ok(payload?.truncated);
  assertTruncated(payload.value, maxBytes, "");
  const marker = payload.value as JsonObject;
  assert.equal(marker[TRUNCATED_KEY], true);
  assert.equal(TRUNCATED_SHA256_KEY in marker, false);
});

test("the cross-language contract fixture is up to date", async () => {
  const { readFileSync } = await import("node:fs");
  const { contractFixtureText } = await import("./helpers/contract-fixture");
  const committed = readFileSync(new URL("../../../fixtures/contract/canonical.json", import.meta.url), "utf8");
  assert.equal(
    committed.replace(/\r\n/g, "\n"),
    contractFixtureText(),
    "fixtures/contract/canonical.json is stale: run npm run contract:fixture -w @agenttrace/sdk",
  );
});
