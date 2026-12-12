import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";

import { createAgentTrace } from "../src/index";
import { systemClock } from "../src/options";
import { TRUNCATED_KEY } from "../src/serialize";
import { createAgentTraceWith, TRUNCATED_FIELDS_ATTRIBUTE } from "../src/tracer";
import type { AgentTraceProblem, ExportedSpan, SpanHandle } from "../src/types";
import { createTestTrace, only } from "./helpers/test-trace";

const ZERO_TRACE_ID = "0".repeat(32);
const ZERO_SPAN_ID = "0".repeat(16);

// ---------------------------------------------------------------------
// Context propagation
// ---------------------------------------------------------------------

test("nested spans form a tree within one trace", async () => {
  const { at, sent } = createTestTrace();

  await at.trace("agent", async () => {
    await at.span("plan", async () => {
      await at.span("lookup", { kind: "retrieval" }, () => "found");
    });
  });

  const spans = await sent();
  const agent = only(spans, "agent");
  const plan = only(spans, "plan");
  const lookup = only(spans, "lookup");
  assert.equal(agent.kind, "agent");
  assert.equal(agent.parentSpanId, undefined);
  assert.equal(plan.kind, "function");
  assert.equal(plan.parentSpanId, agent.spanId);
  assert.equal(lookup.kind, "retrieval");
  assert.equal(lookup.parentSpanId, plan.spanId);
  assert.ok(spans.every((span) => span.traceId === agent.traceId));
  assert.match(agent.traceId, /^[0-9a-f]{32}$/);
});

test("Promise.all siblings each get the right parent, across awaits and timers", async () => {
  const { at, sent } = createTestTrace();

  await at.trace("agent", async () => {
    await Promise.all(
      ["a", "b", "c"].map((name) =>
        at.span(`tool-${name}`, async () => {
          await nextTurn();
          await new Promise<void>((resolve) => setTimeout(resolve, 1));
          await at.span(`inner-${name}`, async () => {
            await nextTurn();
          });
        }),
      ),
    );
  });

  const spans = await sent();
  const agent = only(spans, "agent");
  for (const name of ["a", "b", "c"]) {
    const tool = only(spans, `tool-${name}`);
    assert.equal(tool.parentSpanId, agent.spanId);
    assert.equal(only(spans, `inner-${name}`).parentSpanId, tool.spanId);
  }
});

test("span() without an active span starts a new trace; trace() always does", async () => {
  const { at, sent } = createTestTrace();

  await at.span("standalone", () => {});
  await at.trace("outer", async () => {
    await at.trace("separate", () => {});
  });

  const spans = await sent();
  const standalone = only(spans, "standalone");
  const outer = only(spans, "outer");
  const separate = only(spans, "separate");
  assert.equal(standalone.parentSpanId, undefined);
  assert.equal(standalone.kind, "function");
  assert.equal(separate.parentSpanId, undefined);
  assert.notEqual(separate.traceId, outer.traceId);
  assert.notEqual(standalone.traceId, outer.traceId);
});

test("the span handle exposes the trace and span ids", async () => {
  const { at, sent } = createTestTrace();
  let seen: SpanHandle | undefined;

  await at.trace("agent", (span) => {
    seen = span;
  });

  const [agent] = await sent();
  assert.equal(seen?.traceId, agent?.traceId);
  assert.equal(seen?.spanId, agent?.spanId);
});

test("sequence counts span starts per trace, so same-millisecond siblings keep their order", async () => {
  const { at, sent } = createTestTrace();

  await at.trace("first-trace", async () => {
    await Promise.all([at.span("one", () => nextTurn()), at.span("two", () => nextTurn())]);
    await at.span("three", () => {});
  });
  await at.trace("second-trace", async () => {
    await at.span("again", () => {});
  });

  const spans = await sent();
  assert.deepEqual(
    ["first-trace", "one", "two", "three", "second-trace", "again"].map(
      (name) => only(spans, name).sequence,
    ),
    [0, 1, 2, 3, 0, 1],
  );
  // The fake clock never moved: every span started in the same millisecond.
  assert.equal(new Set(spans.map((span) => span.startTime)).size, 1);
});

test("timestamps come from the clock and never run backwards", async () => {
  const { at, clock, sent } = createTestTrace();

  await at.trace("agent", async () => {
    clock.tick(1500);
  });

  const [agent] = await sent();
  assert.equal(agent?.startTime, "2026-01-01T12:00:00.000Z");
  assert.equal(agent?.endTime, "2026-01-01T12:00:01.500Z");
});

// ---------------------------------------------------------------------
// Outcomes
// ---------------------------------------------------------------------

test("success: status ok, input from options, the return value as output", async () => {
  const { at, sent } = createTestTrace();

  const result = await at.trace("agent", { input: { question: "why?" } }, async () => ({ answer: 42 }));

  assert.deepEqual(result, { answer: 42 });
  const [agent] = await sent();
  assert.equal(agent?.status, "ok");
  assert.deepEqual(agent?.input, { question: "why?" });
  assert.deepEqual(agent?.output, { answer: 42 });
  assert.equal(agent?.error, undefined);
});

test("trace() and span() return fn's own result object, and always a promise", async () => {
  const { at } = createTestTrace();
  const value = { big: "object" };

  const fromSync = at.span("sync", () => value);
  assert.ok(fromSync instanceof Promise);
  assert.equal(await fromSync, value);
  assert.equal(await at.trace("async", async () => value), value);
});

test("setOutput replaces the return value as the recorded output", async () => {
  const { at, sent } = createTestTrace();

  const returned = await at.span("step", (span) => {
    span.setOutput({ summary: "short" });
    return "the full, very long return value";
  });

  assert.equal(returned, "the full, very long return value");
  assert.deepEqual((await sent())[0]?.output, { summary: "short" });
});

test("an undefined input or output is omitted, not recorded as null", async () => {
  const { at, sent } = createTestTrace();

  await at.span("nothing", { input: undefined }, () => undefined);
  await at.span("null", { input: null }, () => null);

  const spans = await sent();
  const nothing = only(spans, "nothing");
  assert.equal(Object.prototype.hasOwnProperty.call(nothing, "input"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(nothing, "output"), false);
  const recordedNull = only(spans, "null");
  assert.equal(recordedNull.input, null);
  assert.equal(recordedNull.output, null);
});

test("a thrown error is recorded and the same error object is rethrown", async () => {
  const { at, sent } = createTestTrace();
  const asyncError = new RangeError("out of range");
  const syncError = new TypeError("sync");

  await assert.rejects(
    at.trace("async-agent", async () => {
      throw asyncError;
    }),
    (error) => error === asyncError,
  );
  // A synchronous throw becomes a rejection, not a synchronous exception.
  const rejected = at.span("sync-step", () => {
    throw syncError;
  });
  await assert.rejects(rejected, (error) => error === syncError);

  const spans = await sent();
  const failed = only(spans, "async-agent");
  assert.equal(failed.status, "error");
  assert.equal(failed.error?.type, "RangeError");
  assert.equal(failed.error?.message, "out of range");
  assert.match(failed.error?.stack ?? "", /RangeError: out of range/);
  assert.equal(Object.prototype.hasOwnProperty.call(failed, "output"), false);
  assert.equal(only(spans, "sync-step").error?.type, "TypeError");
});

test("thrown non-Errors are rethrown unchanged and recorded as error messages", async () => {
  const { at, sent } = createTestTrace();
  const thrownObject = {
    code: 7,
    get message(): never {
      throw new Error("hostile getter");
    },
  };

  for (const [name, thrown] of [
    ["null", null],
    ["string", "plain failure"],
    ["number", 42],
    ["object", thrownObject],
  ] as const) {
    await assert.rejects(
      at.span(name, () => {
        throw thrown;
      }),
      (error) => error === thrown,
    );
  }

  const spans = await sent();
  assert.deepEqual(only(spans, "null").error, { message: "null" });
  assert.deepEqual(only(spans, "string").error, { message: "plain failure" });
  assert.deepEqual(only(spans, "number").error, { message: "42" });
  assert.equal(only(spans, "object").status, "error");
});

test("an error caught inside the span does not mark it failed", async () => {
  const { at, sent } = createTestTrace();

  await at.span("recovering", async () => {
    try {
      await Promise.reject(new Error("transient"));
    } catch {
      return "recovered";
    }
  });

  assert.equal((await sent())[0]?.status, "ok");
});

test("setModel, setUsage and setAttributes are recorded, merged and clamped", async () => {
  const { at, sent } = createTestTrace();

  await at.span("llm", { kind: "llm", attributes: { temperature: 0.2 } }, (span) => {
    span.setModel("m".repeat(300), "anthropic");
    span.setUsage({ inputTokens: 1200, outputTokens: 80 });
    span.setUsage({ costUsd: 0.0123, outputTokens: 3e9 });
    span.setAttributes({ "gen_ai.request.max_tokens": 512, when: new Date(0) });
  });

  const [llm] = await sent();
  assert.equal(llm?.model?.length, 256);
  assert.equal(llm?.provider, "anthropic");
  assert.equal(llm?.inputTokens, 1200);
  assert.equal(llm?.outputTokens, 2_147_483_647);
  assert.equal(llm?.costUsd, 0.0123);
  assert.deepEqual(llm?.attributes, {
    temperature: 0.2,
    "gen_ai.request.max_tokens": 512,
    when: "1970-01-01T00:00:00.000Z",
  });
});

test("names are clamped to 1024 characters; an empty name gets a placeholder", async () => {
  const { at, sent } = createTestTrace();

  await at.span("x".repeat(2000), () => {});
  await at.span("", () => {});

  const names = (await sent()).map((span) => span.name);
  assert.equal(names[0]?.length, 1024);
  assert.equal(names[1], "unnamed");
});

test("an oversized output is replaced by a truncation marker and listed in an attribute", async () => {
  const { at, sent } = createTestTrace({ maxPayloadBytes: 64 * 1024 });

  await at.span("big", { input: "small" }, () => "z".repeat(5 * 1024 * 1024));

  const [big] = await sent();
  assert.equal(big?.input, "small");
  const output = big?.output as Record<string, unknown>;
  assert.equal(output[TRUNCATED_KEY], true);
  assert.ok(Buffer.byteLength(JSON.stringify(output)) <= 64 * 1024);
  assert.deepEqual(big?.attributes, { [TRUNCATED_FIELDS_ATTRIBUTE]: ["output"] });
});

test("calling the handle after the span ended is ignored and reported", async () => {
  const { at, problems, sent } = createTestTrace();
  let handle: SpanHandle | undefined;

  await at.span("step", (span) => {
    handle = span;
    return "done";
  });
  handle?.setOutput("too late");
  handle?.setAttributes({ late: true });

  const [step] = await sent();
  assert.equal(step?.output, "done");
  assert.equal(step?.attributes, undefined);
  assert.deepEqual(
    problems.map((problem) => problem.type),
    ["span_already_ended", "span_already_ended"],
  );
});

// ---------------------------------------------------------------------
// wrap()
// ---------------------------------------------------------------------

test("wrap(): the arguments are the input, the return value the output", async () => {
  const { at, sent } = createTestTrace();
  const add = at.wrap((a: number, b: number) => a + b, { name: "add", kind: "tool" });

  const result = await at.trace("agent", () => add(2, 3));

  assert.equal(result, 5);
  const spans = await sent();
  const addSpan = only(spans, "add");
  assert.equal(addSpan.kind, "tool");
  assert.deepEqual(addSpan.input, [2, 3]);
  assert.equal(addSpan.output, 5);
  assert.equal(addSpan.parentSpanId, only(spans, "agent").spanId);
});

test("wrap() returns exactly what fn returns: sync stays sync, a promise is the same object", async () => {
  const { at, sent } = createTestTrace();
  const pending = Promise.resolve("later");
  const sync = at.wrap(function double(n: number) {
    return n * 2;
  });
  const async = at.wrap(() => pending, { name: "async" });

  const syncResult = sync(21);
  assert.equal(syncResult, 42);
  const returned = async();
  assert.equal(returned, pending);
  assert.equal(await returned, "later");
  assert.equal(sync.name, "double");

  const spans = await sent();
  assert.equal(only(spans, "double").output, 42);
  assert.equal(only(spans, "async").output, "later");
});

test("wrap() keeps `this` and rethrows the same error synchronously", async () => {
  const { at, sent } = createTestTrace();
  const failure = new Error("nope");
  const counter = {
    count: 1,
    increment: at.wrap(function (this: { count: number }, by: number) {
      this.count += by;
      return this.count;
    }, { name: "increment" }),
    fail: at.wrap((): never => {
      throw failure;
    }, { name: "fail" }),
  };

  assert.equal(counter.increment(2), 3);
  assert.throws(() => counter.fail(), (error) => error === failure);

  const spans = await sent();
  assert.equal(only(spans, "increment").output, 3);
  assert.equal(only(spans, "fail").status, "error");
});

// ---------------------------------------------------------------------
// Never break user code
// ---------------------------------------------------------------------

test("a failing transport never reaches user code", async () => {
  const { at, clock, transport, problems } = createTestTrace();
  transport.fallback = new TypeError("fetch failed");

  const result = await at.trace("agent", () => "fine");
  const flushed = at.flush();
  // Let the retries' backoff timers fire.
  await clock.advance(60_000);
  await flushed;

  assert.equal(result, "fine");
  assert.ok(problems.some((problem) => problem.type === "export_failed"));
});

test("a throwing clock or logger never reaches user code", async () => {
  let calls = 0;
  const brokenClock = {
    now(): number {
      calls += 1;
      throw new Error("clock broke");
    },
    setTimeout: () => ({}),
    clearTimeout: () => {},
  };
  const at = createAgentTraceWith(
    {
      apiKey: "k",
      fetch: () => Promise.reject(new Error("unused")),
      clock: brokenClock,
      logger: () => {
        throw new Error("logger broke");
      },
    },
    { env: {}, onBeforeExit: () => () => {} },
  );

  assert.equal(await at.trace("agent", () => "still runs"), "still runs");
  assert.equal(at.wrap((n: number) => n + 1)(1), 2);
  assert.ok(calls > 0);
});

test("values that cannot be serialized never reach user code", async () => {
  const { at, sent } = createTestTrace();
  const hostile = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error("trap");
      },
      get(_target, key) {
        // Promise resolution reads then; every other property throws.
        if (key === "then") {
          return undefined;
        }
        throw new Error("trap");
      },
    },
  );

  const result = await at.span("hostile", { input: hostile, attributes: { hostile } }, () => hostile);

  assert.equal(result, hostile);
  const [span] = await sent();
  assert.equal(span?.input, "[Unserializable]");
  assert.equal(span?.output, "[Unserializable]");
});

test("trace() without a function rejects with a TypeError instead of throwing", async () => {
  const { at } = createTestTrace();

  const result = (at.trace as (name: string, options: object) => Promise<unknown>)("agent", {});
  await assert.rejects(result, TypeError);
});

// ---------------------------------------------------------------------
// Disabled mode and captureContent
// ---------------------------------------------------------------------

test("disabled without an API key: one warning, functions still run, nothing is sent", async () => {
  const problems: AgentTraceProblem[] = [];
  let requests = 0;
  const at = createAgentTraceWith(
    {
      fetch: () => {
        requests += 1;
        return Promise.reject(new Error("unused"));
      },
      logger: (problem) => problems.push(problem),
    },
    { env: {}, onBeforeExit: () => () => {} },
  );
  let handle: SpanHandle | undefined;

  const result = await at.trace("agent", async (span) => {
    handle = span;
    span.setOutput("ignored");
    return at.span("child", () => "value");
  });

  assert.equal(result, "value");
  assert.equal(handle?.traceId, ZERO_TRACE_ID);
  assert.equal(handle?.spanId, ZERO_SPAN_ID);
  assert.equal(at.wrap((n: number) => n * 2)(4), 8);
  await at.flush();
  await at.shutdown();
  assert.equal(requests, 0);
  assert.deepEqual(at.stats(), { queuedSpans: 0, exportedSpans: 0, droppedSpans: 0 });
  assert.deepEqual(
    problems.map((problem) => problem.type),
    ["disabled"],
  );
});

test("enabled: false disables the SDK even with an API key", async () => {
  const { at, transport, problems } = createTestTrace({ enabled: false });

  assert.equal(await at.trace("agent", () => 1), 1);
  await at.flush();

  assert.equal(transport.requests.length, 0);
  assert.deepEqual(
    problems.map((problem) => problem.type),
    ["disabled"],
  );
});

test("the public createAgentTrace reads the key from AGENTTRACE_API_KEY", async () => {
  const saved = process.env.AGENTTRACE_API_KEY;
  delete process.env.AGENTTRACE_API_KEY;
  const warnings: AgentTraceProblem[] = [];
  try {
    const at = createAgentTrace({ logger: (problem) => warnings.push(problem) });
    assert.equal(await at.span("x", () => "ran"), "ran");
    assert.equal(warnings[0]?.type, "disabled");
  } finally {
    if (saved !== undefined) {
      process.env.AGENTTRACE_API_KEY = saved;
    }
  }
});

test("captureContent: false omits every input and output, keeping the rest", async () => {
  const { at, sent } = createTestTrace({ captureContent: false });
  const lookup = at.wrap((city: string) => `sunny in ${city}`, { name: "lookup", kind: "tool" });

  await at.trace("agent", { input: { secret: "prompt" }, attributes: { tenant: "t1" } }, async (span) => {
    span.setUsage({ inputTokens: 5 });
    span.setOutput("secret answer");
    return lookup("Oslo");
  });

  const spans: ExportedSpan[] = await sent();
  assert.equal(spans.length, 2);
  for (const span of spans) {
    assert.equal(Object.prototype.hasOwnProperty.call(span, "input"), false, span.name);
    assert.equal(Object.prototype.hasOwnProperty.call(span, "output"), false, span.name);
  }
  const agent = only(spans, "agent");
  assert.deepEqual(agent.attributes, { tenant: "t1" });
  assert.equal(agent.inputTokens, 5);
});

// ---------------------------------------------------------------------
// flush, shutdown, stats
// ---------------------------------------------------------------------

test("shutdown() sends what is queued, then later spans run but are not recorded", async () => {
  const { at, transport } = createTestTrace();

  await at.trace("before", () => {});
  await at.shutdown();
  assert.equal(transport.spans.length, 1);

  assert.equal(await at.trace("after", () => "ran"), "ran");
  await at.flush();
  assert.deepEqual(
    transport.spans.map((span) => span.name),
    ["before"],
  );
  assert.deepEqual(at.stats(), { queuedSpans: 0, exportedSpans: 1, droppedSpans: 0 });
});

test("a trace's times follow the monotonic clock: a stepped wall clock cannot push a child outside its parent", async () => {
  let wall = Date.UTC(2026, 0, 1);
  let monotonic = 1000;
  const { at, sent } = createTestTrace(
    { clock: { ...systemClock(), now: () => wall } },
    { monotonicNow: () => monotonic },
  );

  await at.trace("root", async () => {
    monotonic += 10;
    wall -= 60_000; // The wall clock is stepped back a minute.
    await at.span("child", () => {
      monotonic += 5;
    });
    monotonic += 10;
  });
  // The next trace starts from the wall clock as it now reads.
  await at.trace("next", () => {});

  const spans = await sent();
  const root = only(spans, "root");
  const child = only(spans, "child");
  assert.deepEqual(
    [root.startTime, child.startTime, child.endTime, root.endTime],
    [
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.010Z",
      "2026-01-01T00:00:00.015Z",
      "2026-01-01T00:00:00.025Z",
    ],
  );
  assert.equal(only(spans, "next").startTime, "2025-12-31T23:59:00.000Z");
});
