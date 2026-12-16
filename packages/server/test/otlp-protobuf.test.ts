import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, test, type TestContext } from "node:test";
import { deflateSync, gzipSync } from "node:zlib";

import { SpanStatusCode } from "@opentelemetry/api";
import { OTLPTraceExporter as JsonExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { OTLPTraceExporter as ProtobufExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor, type ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { Pool } from "pg";

import { createApp, type V1Deps } from "../src/app";
import { runMigrations } from "../src/config/migrate";
import { generateApiKey } from "../src/modules/auth/api-keys";
import { createApiKeysRepository } from "../src/modules/auth/api-keys.repo";
import { findProjectIdByApiKey } from "../src/modules/auth/api-keys.service";
import { decodeExportRequest, encodeExportResponse, encodeStatus, ProtobufDecodeError } from "../src/modules/otlp/otlp-protobuf";
import { createTracingRepository } from "../src/modules/tracing/tracing.repo";
import { getTraceDetail, ingestSpans } from "../src/modules/tracing/tracing.service";
import type { IngestSpan } from "../src/modules/tracing/types";
import { MAX_JSON_DEPTH } from "../src/shared/json";

// --- A protobuf encoder for the tests ---

type Json = Record<string, unknown>;

function varint(value: bigint | number): Buffer {
  let rest = BigInt.asUintN(64, BigInt(value));
  const bytes: number[] = [];
  while (rest >= 0x80n) {
    bytes.push(Number(rest & 0x7fn) | 0x80);
    rest >>= 7n;
  }
  bytes.push(Number(rest));
  return Buffer.from(bytes);
}

const tag = (field: number, wireType: number) => varint(field * 8 + wireType);
const int = (field: number, value: bigint | number) => Buffer.concat([tag(field, 0), varint(value)]);
const bytes = (field: number, value: Uint8Array) => Buffer.concat([tag(field, 2), varint(value.length), value]);
const text = (field: number, value: string) => bytes(field, Buffer.from(value, "utf8"));
const message = (field: number, ...parts: Buffer[]) => bytes(field, Buffer.concat(parts));
const fixed64 = (field: number, value: bigint) => {
  const data = Buffer.alloc(8);
  data.writeBigUInt64LE(value);
  return Buffer.concat([tag(field, 1), data]);
};
const double = (field: number, value: number) => {
  const data = Buffer.alloc(8);
  data.writeDoubleLE(value);
  return Buffer.concat([tag(field, 1), data]);
};

const list = (value: unknown) => (value ?? []) as Json[];

function encodeAnyValue(value: Json): Buffer {
  if ("stringValue" in value) return text(1, value.stringValue as string);
  if ("boolValue" in value) return int(2, value.boolValue === true ? 1 : 0);
  if ("intValue" in value) return int(3, BigInt(value.intValue as string));
  if ("doubleValue" in value) return double(4, Number(value.doubleValue));
  if ("arrayValue" in value) {
    return message(5, ...list((value.arrayValue as Json).values).map((item) => message(1, encodeAnyValue(item))));
  }
  if ("kvlistValue" in value) return message(6, ...encodeAttributes(1, (value.kvlistValue as Json).values));
  if ("bytesValue" in value) return bytes(7, Buffer.from(value.bytesValue as string, "base64"));
  return Buffer.alloc(0);
}

const encodeAttributes = (field: number, attributes: unknown): Buffer[] =>
  list(attributes).map(({ key, value }) => message(field, text(1, key as string), message(2, encodeAnyValue((value ?? {}) as Json))));

function encodeSpan(span: Json): Buffer {
  const status = span.status as Json | undefined;
  return Buffer.concat([
    bytes(1, Buffer.from((span.traceId as string) ?? "", "hex")),
    bytes(2, Buffer.from((span.spanId as string) ?? "", "hex")),
    bytes(4, Buffer.from((span.parentSpanId as string) ?? "", "hex")),
    text(5, (span.name as string) ?? ""),
    int(6, (span.kind as number) ?? 0),
    fixed64(7, BigInt(span.startTimeUnixNano as string)),
    fixed64(8, BigInt(span.endTimeUnixNano as string)),
    ...encodeAttributes(9, span.attributes),
    ...list(span.events).map((event) =>
      message(11, fixed64(1, 1n), text(2, event.name as string), ...encodeAttributes(3, event.attributes)),
    ),
    ...(status === undefined ? [] : [message(15, text(2, (status.message as string) ?? ""), int(3, (status.code as number) ?? 0))]),
  ]);
}

/** A JSON ExportTraceServiceRequest as protobuf. */
function encodeRequest(request: Json): Buffer {
  return Buffer.concat(
    list(request.resourceSpans).map((resourceSpans) =>
      message(
        1,
        message(1, ...encodeAttributes(1, (resourceSpans.resource as Json | undefined)?.attributes)),
        ...list(resourceSpans.scopeSpans).map((scopeSpans) => {
          const scope = (scopeSpans.scope ?? {}) as Json;
          return message(
            2,
            message(1, text(1, (scope.name as string) ?? ""), text(2, (scope.version as string) ?? "")),
            ...list(scopeSpans.spans).map((span) => bytes(2, encodeSpan(span))),
          );
        }),
      ),
    ),
  );
}

const oneSpan = (span: Buffer) => message(1, message(2, bytes(2, span)));

const SPAN: Json = {
  traceId: "5b8efff798038103d269b633813fc60c",
  spanId: "eee19b7ec3c1b174",
  name: "work",
  kind: 1,
  startTimeUnixNano: "1777626000000000000",
  endTimeUnixNano: "1777626001000000000",
};

const requestOf = (...spans: Json[]): Json => ({ resourceSpans: [{ scopeSpans: [{ spans }] }] });

/** The value the decoder gives an AnyValue's bytes. */
function decodeValue(value: Buffer): unknown {
  const request = decodeExportRequest(oneSpan(message(9, text(1, "k"), message(2, value))));
  return request.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes[0]?.value;
}

function fixture(name: string): Json {
  return JSON.parse(readFileSync(path.join(__dirname, "fixtures", "otlp", name), "utf8")) as Json;
}

// --- The decoder ---

test("every AnyValue kind decodes to its proto3 JSON form", () => {
  assert.deepEqual(decodeValue(text(1, "héllo 🌧")), { stringValue: "héllo 🌧" });
  assert.deepEqual(decodeValue(text(1, "")), { stringValue: "" });
  assert.deepEqual(decodeValue(text(1, "﻿bom")), { stringValue: "﻿bom" }, "a leading BOM is kept");
  assert.deepEqual(decodeValue(int(2, 1)), { boolValue: true });
  assert.deepEqual(decodeValue(int(2, 0)), { boolValue: false });
  for (const value of ["0", "127", "128", "268435455", "268435456", "-1", "9007199254740993", "9223372036854775807", "-9223372036854775808"]) {
    assert.deepEqual(decodeValue(int(3, BigInt(value))), { intValue: value });
  }
  assert.deepEqual(decodeValue(double(4, 0.1)), { doubleValue: 0.1 });
  assert.deepEqual(decodeValue(double(4, NaN)), { doubleValue: "NaN" });
  assert.deepEqual(decodeValue(double(4, -Infinity)), { doubleValue: "-Infinity" });
  assert.deepEqual(decodeValue(message(5, message(1, int(3, 1)), message(1))), { arrayValue: { values: [{ intValue: "1" }, {}] } });
  assert.deepEqual(decodeValue(message(5)), { arrayValue: { values: [] } });
  assert.deepEqual(decodeValue(message(6, message(1, text(1, "a"), message(2, int(2, 1))), message(1))), {
    kvlistValue: { values: [{ key: "a", value: { boolValue: true } }, { key: "" }] },
  });
  assert.deepEqual(decodeValue(bytes(7, Buffer.from([0, 255, 16]))), { bytesValue: "AP8Q" });
  assert.deepEqual(decodeValue(Buffer.alloc(0)), {});
});

test("a span's fields, with nanoseconds kept exact", () => {
  const span = Buffer.concat([
    encodeSpan({ ...SPAN, parentSpanId: "00f067aa0ba902b7", startTimeUnixNano: "18446744073709551615", status: { code: 2, message: "no" } }),
    tag(16, 5),
    Buffer.from([1, 1, 0, 0]),
  ]);
  assert.deepEqual(decodeExportRequest(oneSpan(span)).resourceSpans[0]?.scopeSpans[0]?.spans[0], {
    ...SPAN,
    parentSpanId: "00f067aa0ba902b7",
    startTimeUnixNano: "18446744073709551615",
    attributes: [],
    events: [],
    status: { code: 2, message: "no" },
    flags: 257,
  });
});

test("absent fields have their defaults, repeated ones merge or keep the last", () => {
  assert.deepEqual(decodeExportRequest(Buffer.alloc(0)), { resourceSpans: [] });
  assert.deepEqual(decodeExportRequest(oneSpan(Buffer.alloc(0))).resourceSpans[0]?.scopeSpans[0]?.spans[0], {
    traceId: "", spanId: "", parentSpanId: "", name: "", kind: 0, startTimeUnixNano: "0", endTimeUnixNano: "0",
    attributes: [], events: [], flags: 0,
  });
  assert.deepEqual(decodeValue(Buffer.concat([text(1, "first"), int(3, 2)])), { intValue: "2" });
  assert.deepEqual(decodeValue(Buffer.concat([message(5, message(1, int(3, 1))), message(5, message(1, int(3, 2)))])), {
    arrayValue: { values: [{ intValue: "1" }, { intValue: "2" }] },
  });
  const status = decodeExportRequest(oneSpan(Buffer.concat([message(15, int(3, 2)), message(15, text(2, "late"))])));
  assert.deepEqual(status.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.status, { code: 2, message: "late" });
});

test("unknown fields are skipped, whatever their wire type, at every level", () => {
  const unknown = Buffer.concat([
    int(100, 2n ** 63n),
    fixed64(101, 5n),
    text(102, "new in a later version"),
    Buffer.concat([tag(103, 5), Buffer.alloc(4)]),
    // A group holding a field and another group.
    Buffer.concat([tag(104, 3), int(1, 7), tag(105, 3), text(2, "x"), tag(105, 4), tag(104, 4)]),
    // A field this reads, with a wire type it does not have.
    int(1, 3),
  ]);
  const plain = encodeSpan(SPAN);
  const value = message(9, text(1, "k"), message(2, int(3, 1)));
  const expected = decodeExportRequest(message(1, message(1), message(2, message(1), bytes(2, Buffer.concat([plain, value])))));
  const noisy = Buffer.concat([
    unknown,
    message(
      1,
      unknown,
      message(1, unknown),
      message(
        2,
        unknown,
        message(1, unknown),
        bytes(2, Buffer.concat([unknown, plain, message(9, unknown, text(1, "k"), message(2, unknown, int(3, 1)), unknown), unknown])),
      ),
    ),
    unknown,
  ]);
  assert.deepEqual(decodeExportRequest(noisy), expected);
});

test("malformed bytes are a ProtobufDecodeError that says what and where", () => {
  const cases: Array<[Buffer, RegExp]> = [
    [Buffer.from([0x0a]), /ends in the middle of a field at byte 1$/],
    [Buffer.from([0x0a, 0x05, 0x00]), /ends in the middle of a field at byte 2$/],
    [Buffer.from([0x0a, ...Array<number>(9).fill(0xff), 0x01]), /ends in the middle/],
    [Buffer.from(Array<number>(11).fill(0xff)), /varint is longer than 10 bytes/],
    [Buffer.from([0x00, 0x00]), /invalid field number/],
    [Buffer.from([0x0e]), /unknown wire type 6/],
    [Buffer.from([0x0f]), /unknown wire type 7/],
    [tag(9, 4), /a group ends that did not start/],
    [Buffer.concat([tag(9, 3), tag(10, 4)]), /a group ends that did not start/],
    [tag(9, 3), /ends in the middle/],
    [Buffer.alloc(1_000_000, tag(9, 3)), /groups are nested too deep/],
    [oneSpan(bytes(5, Buffer.from([0xff, 0xfe]))), /a string is not valid UTF-8/],
    [Buffer.from('{"resourceSpans":[]}'), /./],
  ];
  for (const [body, expected] of cases) {
    assert.throws(() => decodeExportRequest(body), (error) => error instanceof ProtobufDecodeError && expected.test(error.message));
  }
});

test("an inner message cannot read past its own end", () => {
  // The span says it holds 2 bytes: a name of 5, whose bytes are outside it.
  const body = message(1, message(2, Buffer.concat([tag(2, 2), varint(2), Buffer.from([0x2a, 0x05]), Buffer.from("hello")])));
  assert.throws(() => decodeExportRequest(body), /ends in the middle of a field/);
});

test("cut or corrupted anywhere, a request decodes or is a ProtobufDecodeError", () => {
  const whole = encodeRequest(fixture("genai-semconv.json"));
  const check = (body: Buffer) => {
    try {
      decodeExportRequest(body);
    } catch (error) {
      assert.ok(error instanceof ProtobufDecodeError, String(error));
    }
  };
  for (let length = 0; length < whole.length; length += 1) {
    check(whole.subarray(0, length));
  }
  for (let index = 0; index < whole.length; index += 1) {
    for (const value of [0x00, 0x7f, 0x80, 0xff]) {
      const body = Buffer.from(whole);
      body[index] = value;
      check(body);
    }
  }
});

test("the answers: Status and ExportTraceServiceResponse", () => {
  assert.equal(encodeStatus({ code: 3, message: "né" }).toString("hex"), "080312036ec3a9");
  assert.equal(encodeExportResponse().length, 0);
  assert.equal(encodeExportResponse({ rejectedSpans: 300, errorMessage: "x" }).toString("hex"), "0a0608ac02120178");
});

// --- The route ---

const KEY = "at_test_otlp_key";
const notUsed = () => Promise.reject(new Error("not used"));

async function listen(t: { after(fn: () => void): void }, v1: V1Deps): Promise<string> {
  const server = createApp({ v1 }).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const readers = { listTraces: notUsed, getTraceDetail: notUsed, getTraceOutline: notUsed, getSpan: notUsed, getCassette: notUsed, getDiff: notUsed };

async function startApp(t: TestContext, { limit = 5 * 1024 * 1024, fail = false } = {}) {
  const batches: IngestSpan[][] = [];
  const baseUrl = await listen(t, {
    ...readers,
    findProjectIdByApiKey: async (key) => (key === KEY ? "7b0c2f3e-0000-4000-8000-000000000001" : null),
    ingestSpans: async (_projectId, spans) => {
      if (fail) throw new Error("connection to 10.0.0.5 refused");
      batches.push([...spans]);
      return { accepted: spans.length, duplicates: 0 };
    },
    ingestMaxBodyBytes: limit,
  });
  async function post(body: Uint8Array, headers: Record<string, string> = {}) {
    const response = await fetch(`${baseUrl}/otlp/v1/traces`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/x-protobuf", ...headers },
      body: new Uint8Array(body),
    });
    return { status: response.status, type: response.headers.get("content-type"), headers: response.headers, body: Buffer.from(await response.arrayBuffer()) };
  }
  return { batches, post };
}

const PROTOBUF = "application/x-protobuf";

/** The message of a google.rpc.Status, whose code must be `code`. */
function statusMessage(body: Buffer, code: number): string {
  assert.deepEqual([...body.subarray(0, 3)], [0x08, code, 0x12]);
  // The length is a varint of one or two bytes here.
  const start = (body[3] as number) < 0x80 ? 4 : 5;
  const text = body.subarray(start).toString("utf8");
  assert.ok(body.equals(encodeStatus({ code, message: text })));
  return text;
}

test("protobuf and JSON store the same spans", async (t) => {
  for (const name of ["genai-semconv.json", "vercel-ai-sdk.json"]) {
    const { batches, post } = await startApp(t);
    const json = fixture(name);
    const asProtobuf = await post(encodeRequest(json));
    assert.deepEqual([asProtobuf.status, asProtobuf.type, asProtobuf.body.length], [200, PROTOBUF, 0]);
    const asJson = await post(Buffer.from(JSON.stringify(json)), { "content-type": "application/json" });
    assert.deepEqual([asJson.status, asJson.type, asJson.body.toString()], [200, "application/json; charset=utf-8", "{}"]);
    assert.ok((batches[0]?.length ?? 0) > 0);
    assert.deepEqual(batches[0], batches[1]);
  }
});

test("gzip and deflate bodies, and an empty export", async (t) => {
  const { batches, post } = await startApp(t);
  const body = encodeRequest(requestOf(SPAN));
  assert.equal((await post(gzipSync(body), { "content-encoding": "gzip" })).status, 200);
  assert.equal((await post(deflateSync(body), { "content-encoding": "deflate" })).status, 200);
  assert.deepEqual(batches.map((batch) => batch.map((span) => span.name)), [["work"], ["work"]]);
  assert.equal((await post(Buffer.alloc(0))).status, 200);
  assert.equal(batches.length, 2);
});

test("partial success: a span with a bad id is rejected, the rest are stored, as in JSON", async (t) => {
  const { batches, post } = await startApp(t);
  const request = requestOf({ ...SPAN, spanId: "abcd", name: "short id" }, SPAN);
  const response = await post(encodeRequest(request));
  assert.deepEqual([response.status, response.type], [200, PROTOBUF]);
  assert.deepEqual(batches.map((batch) => batch.map((span) => span.name)), [["work"]]);
  const json = await post(Buffer.from(JSON.stringify(request)), { "content-type": "application/json" });
  const { partialSuccess } = JSON.parse(json.body.toString()) as { partialSuccess: { rejectedSpans: string; errorMessage: string } };
  assert.equal(partialSuccess.rejectedSpans, "1");
  assert.ok(response.body.equals(encodeExportResponse({ rejectedSpans: 1, errorMessage: partialSuccess.errorMessage })));
});

test("a value nested too deep rejects only its span, at the depth JSON has", async (t) => {
  const { batches, post } = await startApp(t);
  const nested = (levels: number): Json => {
    let value: Json = { stringValue: "x" };
    for (let level = 0; level < levels; level += 1) {
      value = level % 2 === 0 ? { arrayValue: { values: [value] } } : { kvlistValue: { values: [{ key: "k", value }] } };
    }
    return value;
  };
  const spanWith = (id: string, value: Json): Json => ({ ...SPAN, spanId: id, name: id, attributes: [{ key: "deep", value }] });
  const request = requestOf(
    spanWith("00000000000000a1", nested(MAX_JSON_DEPTH - 1)),
    spanWith("00000000000000a2", nested(MAX_JSON_DEPTH)),
    spanWith("00000000000000a3", nested(MAX_JSON_DEPTH + 1)),
    SPAN,
  );
  assert.equal((await post(encodeRequest(request))).status, 200);
  assert.equal((await post(Buffer.from(JSON.stringify(request)), { "content-type": "application/json" })).status, 200);
  assert.deepEqual(batches[0]?.map((span) => span.name), ["00000000000000a1", "work"]);
  assert.deepEqual(batches[0], batches[1]);

  // Far deeper than the stack allows, so only a decoder that stops early passes.
  // Built from the inside out as a list of headers, so it is joined once.
  const parts = [text(1, "x")];
  let size = parts[0]?.length ?? 0;
  for (let level = 0; level < 20_000; level += 1) {
    for (const field of [1, 5]) {
      const header = Buffer.concat([tag(field, 2), varint(size)]);
      parts.push(header);
      size += header.length;
    }
  }
  const value = Buffer.concat(parts.reverse());
  const deep = Buffer.concat([encodeSpan(SPAN), message(9, text(1, "deep"), message(2, value))]);
  const response = await post(message(1, message(2, bytes(2, deep), bytes(2, encodeSpan({ ...SPAN, spanId: "00000000000000a5" })))));
  assert.equal(response.status, 200);
  assert.deepEqual(batches[2]?.map((span) => span.spanId), ["00000000000000a5"]);
});

test("a bad body is a 400 Status in protobuf", async (t) => {
  const { batches, post } = await startApp(t);
  const bad = await post(encodeRequest(requestOf(SPAN)).subarray(0, 40));
  assert.deepEqual([bad.status, bad.type], [400, PROTOBUF]);
  assert.match(statusMessage(bad.body, 3), /^The body must be an OTLP ExportTraceServiceRequest in protobuf: .+ at byte \d+$/);

  const gzip = gzipSync(encodeRequest(requestOf(SPAN)));
  for (const body of [Buffer.from("not gzip"), gzip.subarray(0, gzip.length - 12)]) {
    const corrupt = await post(body, { "content-encoding": "gzip" });
    assert.equal(corrupt.status, 400);
    assert.equal(statusMessage(corrupt.body, 3), "Request body could not be decompressed");
  }

  const many = await post(encodeRequest(requestOf(...Array.from({ length: 1001 }, () => SPAN))));
  assert.equal(many.status, 400);
  assert.match(statusMessage(many.body, 3), /^An export may hold at most 1000 spans; got more than 1000\./);
  assert.equal(batches.length, 0);
});

// Each export ends in something malformed. Only a server that reads or
// converts past the 1000-span limit gets there and reports that instead, so
// these show that it stops early, without timing it.
test("protobuf: decoding stops at the 1001st span, before the bytes after it", async (t) => {
  const { batches, post } = await startApp(t);
  const emptySpans = (count: number) => Array.from({ length: count }, () => bytes(2, Buffer.alloc(0)));
  const malformed = Buffer.from([0]); // Field number 0 does not exist.
  // Over two resources: the limit is the whole export's.
  const exportOf = (count: number) =>
    Buffer.concat([message(1, message(2, ...emptySpans(600))), message(1, message(2, ...emptySpans(count - 600), malformed))]);

  const atLimit = await post(exportOf(1000));
  assert.equal(atLimit.status, 400);
  assert.match(statusMessage(atLimit.body, 3), /invalid field number at byte \d+$/, "at the limit, the malformed bytes are reached");

  const over = await post(exportOf(1001));
  assert.equal(over.status, 400);
  assert.match(statusMessage(over.body, 3), /^An export may hold at most 1000 spans; got more than 1000\. Lower the exporter's batch size/);
  assert.equal(batches.length, 0);
});

test("JSON: spans are counted before any is converted", async (t) => {
  const { batches, post } = await startApp(t);
  const emptySpans = (count: number) => ({ scopeSpans: [{ spans: Array.from({ length: count }, () => ({})) }] });
  // The count skips the malformed last entry; the conversion refuses it.
  const send = async (count: number) => {
    const body = { resourceSpans: [emptySpans(600), emptySpans(count - 600), "malformed"] };
    const response = await post(Buffer.from(JSON.stringify(body)), { "content-type": "application/json" });
    return { status: response.status, message: (JSON.parse(response.body.toString()) as { message: string }).message };
  };

  assert.deepEqual(await send(1000), { status: 400, message: "resourceSpans[2] must be an object" });

  const over = await send(1001);
  assert.equal(over.status, 400);
  assert.match(over.message, /^An export may hold at most 1000 spans; got 1001\. Lower the exporter's batch size/);
  assert.equal(batches.length, 0);
});

test("exactly 1000 spans are accepted, in protobuf and JSON", async (t) => {
  const { batches, post } = await startApp(t);
  const request = requestOf(...Array.from({ length: 1000 }, (_, index) => ({ ...SPAN, spanId: (index + 1).toString(16).padStart(16, "0") })));
  assert.equal((await post(encodeRequest(request))).status, 200);
  assert.equal((await post(Buffer.from(JSON.stringify(request)), { "content-type": "application/json" })).status, 200);
  assert.deepEqual(batches.map((batch) => batch.length), [1000, 1000]);
});

test("a wrong or missing key is a 401 Status in protobuf, before the body is read", async (t) => {
  const { batches, post } = await startApp(t, { limit: 10 });
  // Over the limit and not protobuf: still a 401, so neither was looked at.
  const wrong = await post(Buffer.alloc(1000, 0xff), { authorization: "Bearer at_wrong" });
  assert.deepEqual([wrong.status, wrong.type], [401, PROTOBUF]);
  assert.equal(statusMessage(wrong.body, 16), "Invalid or revoked API key");
  assert.equal(wrong.headers.get("www-authenticate"), 'Bearer realm="reincarn8"');
  assert.equal((await post(Buffer.alloc(0), { authorization: "" })).status, 401);
  assert.equal(batches.length, 0);
});

test("a body over the limit is a 413, also when only its inflated size is", async (t) => {
  const { post } = await startApp(t, { limit: 1000 });
  const body = encodeRequest(requestOf({ ...SPAN, name: "n".repeat(1000) }));
  for (const response of [await post(body), await post(gzipSync(body), { "content-encoding": "gzip" })]) {
    assert.deepEqual([response.status, response.type], [413, PROTOBUF]);
    assert.equal(statusMessage(response.body, 3), "Request body exceeds the 1000-byte limit");
  }
});

test("a 500 is a fixed Status in protobuf", async (t) => {
  const logged = t.mock.method(console, "error", () => undefined);
  const { post } = await startApp(t, { fail: true });
  const response = await post(encodeRequest(requestOf(SPAN)));
  assert.deepEqual([response.status, response.type], [500, PROTOBUF]);
  assert.equal(statusMessage(response.body, 13), "Internal server error");
  assert.equal(logged.mock.callCount(), 1);
});

// --- The real exporters ---

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || undefined;

describe(
  "the OpenTelemetry exporters, on PostgreSQL",
  { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set: skipping the exporter test" : false },
  () => {
    let pool: Pool;
    before(async () => {
      await runMigrations(TEST_DATABASE_URL ?? "");
      pool = new Pool({ connectionString: TEST_DATABASE_URL });
    });
    after(async () => pool.end());

    /** A new project's key, so the same trace ids can be stored once per exporter. */
    async function newKey(): Promise<string> {
      const { key, keyHash, keyPrefix } = generateApiKey();
      await createApiKeysRepository(pool).createApiKey(`otlp-protobuf-${randomUUID()}`, { keyHash, keyPrefix });
      return key;
    }

    async function recordSpans(): Promise<ReadableSpan[]> {
      const memory = new InMemorySpanExporter();
      const provider = new BasicTracerProvider({
        resource: resourceFromAttributes({ "service.name": "exporter-test" }),
        spanProcessors: [new SimpleSpanProcessor(memory)],
      });
      const tracer = provider.getTracer("reincarn8-test", "1.2.3");
      const chat = tracer.startSpan("chat gpt-4o-mini", {
        attributes: {
          "gen_ai.operation.name": "chat",
          "gen_ai.request.model": "gpt-4o-mini",
          "gen_ai.usage.input_tokens": 120,
          "gen_ai.usage.output_tokens": 30,
        },
      });
      // The API drops lists of keys and bytes, which other languages' SDKs
      // send, so these go on the recorded span itself.
      const values: Record<string, unknown> = {
        string: "héllo 🌧",
        empty: "",
        yes: true,
        no: false,
        int: 42,
        negative: -7,
        big: 9007199254740991,
        double: 0.1,
        array: ["a", "b"],
        numbers: [1, 2.5, -3],
        kvlist: { nested: { list: [1, "two", true] }, none: {} },
        bytes: new Uint8Array([0, 255, 16]),
      };
      Object.assign((chat as unknown as ReadableSpan).attributes, values);
      chat.end();
      const tool = tracer.startSpan("get_weather");
      tool.recordException(new TypeError("no such city"));
      tool.setStatus({ code: SpanStatusCode.ERROR, message: "failed" });
      tool.end();
      const spans = memory.getFinishedSpans();
      await provider.shutdown().catch(() => undefined);
      return spans;
    }

    test("the protobuf exporter stores what the JSON exporter stores, for every AnyValue kind", async (t) => {
      const tracing = { repository: createTracingRepository(pool) };
      const apiKeys = { repository: createApiKeysRepository(pool) };
      const baseUrl = await listen(t, {
        ...readers,
        findProjectIdByApiKey: (candidate) => findProjectIdByApiKey(candidate, apiKeys),
        ingestSpans: (projectId, spans) => ingestSpans(projectId, spans, tracing),
        getTraceDetail: (projectId, traceId) => getTraceDetail(projectId, traceId, tracing),
        ingestMaxBodyBytes: 5 * 1024 * 1024,
      });
      const spans = await recordSpans();
      assert.equal(spans.length, 2);

      async function roundTrip(Exporter: typeof ProtobufExporter | typeof JsonExporter) {
        const key = await newKey();
        const headers = { Authorization: `Bearer ${key}` };
        const exporter = new Exporter({ url: `${baseUrl}/otlp/v1/traces`, headers });
        const result = await new Promise<{ code: number; error?: Error }>((resolve) => exporter.export(spans, resolve));
        assert.equal(result.code, 0, result.error?.message);
        await exporter.shutdown();
        return Promise.all(
          spans.map(async (span) => {
            const response = await fetch(`${baseUrl}/v1/traces/${span.spanContext().traceId}`, { headers });
            assert.equal(response.status, 200);
            const detail = (await response.json()) as {
              trace: Record<string, unknown>;
              spans: Array<{ attributes: Record<string, unknown>; error: unknown; model: unknown }>;
            };
            // When each export was stored: the one thing that differs.
            delete detail.trace.updatedAt;
            return detail;
          }),
        );
      }

      const viaProtobuf = await roundTrip(ProtobufExporter);
      assert.deepEqual(viaProtobuf, await roundTrip(JsonExporter));

      const [chat, tool] = viaProtobuf.map((trace) => trace.spans[0]);
      assert.equal(chat?.model, "gpt-4o-mini");
      assert.deepEqual(chat?.attributes, {
        "gen_ai.operation.name": "chat",
        "service.name": "exporter-test",
        string: "héllo 🌧",
        empty: "",
        yes: true,
        no: false,
        int: 42,
        negative: -7,
        big: 9007199254740991,
        double: 0.1,
        array: ["a", "b"],
        numbers: [1, 2.5, -3],
        kvlist: { nested: { list: [1, "two", true] }, none: {} },
        bytes: "AP8Q",
      });
      assert.equal((tool?.error as { type: string }).type, "TypeError");
    });
  },
);
