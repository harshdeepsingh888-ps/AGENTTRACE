import assert from "node:assert/strict";
import test from "node:test";

// The SDK from source, with its own test transport and fake OpenAI client.
import { wrapOpenAI } from "../../sdk/src/index";
import { createFakeOpenAI } from "../../sdk/test/helpers/fake-llm";
import { createTestTrace } from "../../sdk/test/helpers/test-trace";
import { DEFAULT_INGEST_MAX_BODY_BYTES } from "../src/config/limits";
import { validateSpanBatch } from "../src/modules/tracing/span-validation";

/**
 * The contract between the SDK and this server: whatever an application
 * hands the SDK, what the SDK sends passes validation, in request bodies
 * under the server's default size limit. If either side changes in a way
 * that breaks the other, this fails here rather than in production as
 * spans the server rejects.
 */

const MiB = 1024 * 1024;
/** 5 MB: more than one payload (1 MiB) or one batch (4 MiB) can carry. */
const HUGE = "x".repeat(5 * MiB);
/** NUL characters and unpaired surrogates: Postgres stores neither. */
const NASTY = "nul\u0000 high\uD800 low\uDC00 pair😀 end";
const LONG_NAME = `${"n".repeat(2000)}${NASTY}`;

/** A value with everything JSON.stringify chokes on, and a 5 MB string. */
function hostile(): Record<string, unknown> {
  const value: Record<string, unknown> = {
    big: 10n ** 30n,
    text: NASTY,
    huge: HUGE,
    [`key\u0000nul`]: 1,
    ["key\uD800lone"]: 2,
    nested: { deeper: { text: NASTY, nan: Number.NaN, inf: -Infinity } },
    when: new Date("invalid"),
    bytes: new Uint8Array(1024),
    fn: () => 1,
    sym: Symbol("s"),
  };
  value.self = value;
  value.list = [value, new Map<unknown, unknown>([[value, NASTY]]), new Set([1n, NASTY])];
  return value;
}

function hostileError(): Error {
  const error = new Error(`${HUGE}${NASTY}`);
  error.name = LONG_NAME;
  return error;
}

test("spans built from hostile values pass the server's validation, in bodies under its limit", async () => {
  const { at, transport } = createTestTrace();
  const { client } = createFakeOpenAI(() => ({
    id: NASTY,
    model: LONG_NAME,
    choices: [{ index: 0, message: { role: "assistant", content: HUGE + NASTY }, finish_reason: NASTY }],
    usage: { prompt_tokens: 1e15, completion_tokens: -5 },
  }));
  const openai = wrapOpenAI(client, { agentTrace: at });
  const tool = at.wrap((..._args: unknown[]) => hostile(), { name: LONG_NAME, kind: "tool" });

  await at
    .trace(LONG_NAME, { input: hostile(), attributes: hostile() }, async (root) => {
      root.setModel(LONG_NAME, LONG_NAME);
      root.setUsage({ inputTokens: Number.MAX_VALUE, outputTokens: 1.5, costUsd: 1e12 });
      root.setAttributes({ [LONG_NAME]: HUGE, extra: hostile() });

      for (let index = 0; index < 3; index += 1) {
        tool(hostile(), 10n, NASTY);
        await openai.chat.completions.create({ model: LONG_NAME, messages: [hostile()] });
        await at
          .span(`${index} ${LONG_NAME}`, { input: hostile(), attributes: hostile() }, (span) => {
            span.setOutput(hostile());
            span.setUsage({ inputTokens: -1, outputTokens: Number.NaN, costUsd: -3 });
            throw hostileError();
          })
          .catch(() => undefined);
      }
      root.setOutput(hostile());
      throw hostileError();
    })
    .catch(() => undefined);
  await at.flush();

  // 1 root + 3 × (tool + llm + span).
  assert.equal(transport.spans.length, 10);
  assert.ok(transport.requests.length > 1, "the spans did not fit one request");
  for (const [index, request] of transport.requests.entries()) {
    const bytes = Buffer.byteLength(request.text, "utf8");
    assert.ok(bytes <= DEFAULT_INGEST_MAX_BODY_BYTES, `request ${index} is ${bytes} bytes`);
    const result = validateSpanBatch(JSON.parse(request.text));
    assert.ok(result.ok, `request ${index}: ${JSON.stringify(result.ok ? [] : result.issues.slice(0, 5))}`);
  }
  assert.deepEqual(at.stats(), { queuedSpans: 0, exportedSpans: 10, droppedSpans: 0 });
});

test("every kind and status the SDK sends is one the server accepts", async () => {
  const { at, transport } = createTestTrace();

  await at.trace("agent", async () => {
    for (const kind of ["agent", "llm", "tool", "retrieval", "function"] as const) {
      await at.span(kind, { kind }, () => kind);
      await at
        .span(`${kind} failing`, { kind }, () => {
          throw "a thrown string";
        })
        .catch(() => undefined);
    }
  });
  await at.flush();

  const result = validateSpanBatch(JSON.parse(transport.requests[0]?.text ?? "null"));
  assert.ok(result.ok, JSON.stringify(result.ok ? [] : result.issues));
  assert.equal(result.spans.length, 11);
  assert.deepEqual(
    new Set(result.spans.map((span) => span.status)),
    new Set(["ok", "error"]),
  );
});

test("a span with more attributes than the server takes is cut by the SDK, and the drop is counted", async () => {
  const { at, transport } = createTestTrace();
  const many = Object.fromEntries(Array.from({ length: 300 }, (_, index) => [`user.${index}`, index]));

  await at.trace("agent", { attributes: many }, async (root) => {
    root.setAttributes({ "user.late": true });
  });
  await at.flush();

  const result = validateSpanBatch(JSON.parse(transport.requests[0]?.text ?? "null"));
  assert.ok(result.ok, JSON.stringify(result.ok ? [] : result.issues));
  const attributes = result.spans[0]?.attributes ?? {};
  assert.equal(attributes["user.0"], 0);
  assert.equal(attributes["user.223"], 223);
  assert.equal(attributes["user.224"], undefined);
  assert.equal(attributes["agenttrace.dropped_attributes"], 77);
});

test("spans the Python SDK sends pass the server's validation", async () => {
  // Written by python/tests/test_python_spans_fixture.py from hostile values.
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const body: unknown = JSON.parse(
    readFileSync(join(__dirname, "..", "..", "..", "fixtures", "contract", "python-spans.json"), "utf8"),
  );
  const result = validateSpanBatch(body);
  assert.ok(result.ok, JSON.stringify(result.ok ? [] : result.issues.slice(0, 5)));
  assert.equal(result.spans.length, 7);
  assert.ok(Buffer.byteLength(JSON.stringify(body)) <= DEFAULT_INGEST_MAX_BODY_BYTES);
  // Given 300 attributes: the SDK keeps 224 and counts the rest.
  const many = result.spans.find((span) => span.name === "many attributes")?.attributes ?? {};
  assert.equal(many["user.223"], 223);
  assert.equal(many["user.224"], undefined);
  assert.equal(many["agenttrace.dropped_attributes"], 77);
  // Given a 100,000-deep input: the SDK cut it at 64 levels.
  const deep = result.spans.find((span) => span.name === "deep");
  assert.ok(JSON.stringify(deep?.input).includes("[Too deep]"));
});
