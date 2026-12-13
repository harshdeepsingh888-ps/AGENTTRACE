import assert from "node:assert/strict";
import test from "node:test";

import {
  OUTPUT_SOURCE_ATTRIBUTE,
  REPLAY_DIVERGENCE_ATTRIBUTE,
  REPLAY_FROM_SPAN_ATTRIBUTE,
  REPLAY_MODE_ATTRIBUTE,
  REPLAY_SOURCE_SPAN_ATTRIBUTE,
  REPLAY_SOURCE_TRACE_ATTRIBUTE,
} from "../src/attributes";
import { ReplayBlockedError, ReplayDivergenceError, ReplaySetupError } from "../src/index";
import type { CassetteFetch } from "../src/replay/cassette";
import type { Cassette, CassetteSpan, ReplayOptions, ReplayResult } from "../src/replay/types";
import { createAgentTraceWith } from "../src/tracer";
import type { AgentTrace, AgentTraceOptions, ExportedSpan } from "../src/types";
import { toCassette } from "./helpers/cassette";
import { FakeFetch } from "./helpers/fake-fetch";
import { createTestTrace, only } from "./helpers/test-trace";

const ZERO_TRACE_ID = "0".repeat(32);

// ---------------------------------------------------------------------
// A small agent: plan with the LLM, get the weather (retrying once),
// answer with the LLM, email the answer.
// ---------------------------------------------------------------------

interface WeatherImpl {
  weather(city: string, attempt: number): string;
  /** The first LLM prompt; defaults to "plan: <question>". */
  plan?: string;
  /** Makes an extra retrieval call after planning. */
  extraLookup?: boolean;
  /** Calls a notify tool after sending the email. */
  notify?: boolean;
}

function weatherAgent(at: AgentTrace, impl: WeatherImpl) {
  const calls = { chat: 0, weather: 0, email: 0, notify: 0 };
  const errors: unknown[] = [];
  const chat = at.wrap(
    async (prompt: string) => {
      calls.chat += 1;
      return prompt.startsWith("answer: ") ? `It is ${prompt.slice("answer: ".length)}` : "call get_weather";
    },
    { name: "chat", kind: "llm" },
  );
  const getWeather = at.wrap(
    async (city: string) => {
      calls.weather += 1;
      return impl.weather(city, calls.weather);
    },
    { name: "get_weather", kind: "tool" },
  );
  const sendEmail = at.wrap(
    async (to: string, body: string) => {
      calls.email += 1;
      return { sent: true, to, body };
    },
    { name: "send_email", kind: "tool" },
  );
  const notify = at.wrap(
    async () => {
      calls.notify += 1;
    },
    { name: "notify", kind: "tool" },
  );
  const run = (question: string) =>
    at.trace("agent", { input: { question } }, async () => {
      await chat(impl.plan ?? `plan: ${question}`);
      if (impl.extraLookup === true) {
        await at.span("lookup", { kind: "retrieval", input: question }, () => "notes");
      }
      let weather: string;
      try {
        weather = await getWeather("Paris");
      } catch (error) {
        errors.push(error);
        weather = await getWeather("Paris");
      }
      const answer = await chat(`answer: ${weather}`);
      await sendEmail("me@example.com", answer);
      if (impl.notify === true) {
        await notify();
      }
      return answer;
    });
  return { run, calls, errors };
}

const QUESTION = "Weather in Paris?";

function timeoutOnFirstCall(_city: string, attempt: number): string {
  if (attempt === 1) {
    const error = new Error("weather API timed out");
    error.name = "TimeoutError";
    throw error;
  }
  return "sunny";
}

/** Records the agent once: chat, get_weather (fails), get_weather, chat, send_email. */
async function recordWeather(options: Partial<AgentTraceOptions> = {}) {
  const recorder = createTestTrace(options);
  const agent = weatherAgent(recorder.at, { weather: timeoutOnFirstCall });
  await agent.run(QUESTION);
  const cassette = toCassette(await recorder.sent());
  const named = (name: string) => cassette.spans.filter((span) => span.name === name);
  const [plan, answer] = named("chat") as [CassetteSpan, CassetteSpan];
  const [failed, retry] = named("get_weather") as [CassetteSpan, CassetteSpan];
  const email = named("send_email")[0] as CassetteSpan;
  const root = named("agent")[0] as CassetteSpan;
  return { cassette, root, plan, failed, retry, answer, email };
}

function replaySpans(spans: readonly ExportedSpan[], result: ReplayResult<unknown>): ExportedSpan[] {
  return spans.filter((span) => span.traceId === result.traceId);
}

function spansNamed(spans: readonly ExportedSpan[], name: string): ExportedSpan[] {
  return spans.filter((span) => span.name === name).sort((a, b) => a.sequence - b.sequence);
}

function attribute(span: ExportedSpan | undefined, key: string): unknown {
  return span?.attributes?.[key];
}

async function rejectsWithSetup(promise: Promise<unknown>, code: string): Promise<ReplaySetupError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof ReplaySetupError, `expected a ReplaySetupError, got ${String(caught)}`);
  assert.equal(caught.code, code, caught.message);
  return caught;
}

// ---------------------------------------------------------------------
// Replaying from a step
// ---------------------------------------------------------------------

test("replay from the failed tool serves the steps before it and runs the rest live", async () => {
  const source = await recordWeather();
  const { at, sent } = createTestTrace();
  const agent = weatherAgent(at, { weather: () => "sunny" });

  const result = await at.replay({ cassette: source.cassette, fromSpanId: source.failed.spanId }, () =>
    agent.run(QUESTION),
  );

  assert.deepEqual(result.outcome, { ok: true, value: "It is sunny" });
  assert.equal(result.sourceTraceId, source.cassette.trace.traceId);
  assert.equal(result.fromSpanId, source.failed.spanId);
  assert.equal(result.reachedReplayPoint, true);
  assert.equal(result.inputsVerified, true);
  assert.notEqual(result.traceId, source.cassette.trace.traceId);
  // The plan was served; get_weather and the answer ran; the email had
  // the recorded input, so it was served rather than sent again.
  assert.deepEqual(agent.calls, { chat: 1, weather: 1, email: 0, notify: 0 });
  assert.deepEqual(result.calls, { cached: 2, live: 3, blocked: 0 });
  assert.deepEqual(
    result.steps.map((step) => [step.name, step.mode, step.sourceSpanId]),
    [
      ["agent", "live", source.root.spanId],
      ["chat", "cached", source.plan.spanId],
      ["get_weather", "live", source.failed.spanId],
      ["chat", "live", source.answer.spanId],
      ["send_email", "cached", source.email.spanId],
    ],
  );
  // The recorded retry was not made: the live call succeeded.
  assert.deepEqual(
    result.divergences.map((divergence) => [divergence.kind, divergence.region, divergence.name, divergence.sourceSpanId]),
    [["missing_call", "after", "get_weather", source.retry.spanId]],
  );

  const spans = replaySpans(await sent(), result);
  assert.equal(spans.length, 5);
  const root = only(spans, "agent");
  assert.equal(attribute(root, REPLAY_SOURCE_TRACE_ATTRIBUTE), source.cassette.trace.traceId);
  assert.equal(attribute(root, REPLAY_FROM_SPAN_ATTRIBUTE), source.failed.spanId);
  assert.equal(attribute(root, REPLAY_MODE_ATTRIBUTE), "live");
  assert.equal(attribute(root, REPLAY_SOURCE_SPAN_ATTRIBUTE), source.root.spanId);

  const [plan, answer] = spansNamed(spans, "chat");
  assert.equal(attribute(plan, REPLAY_MODE_ATTRIBUTE), "cached");
  assert.equal(attribute(plan, REPLAY_SOURCE_SPAN_ATTRIBUTE), source.plan.spanId);
  assert.equal(plan?.output, "call get_weather");
  assert.equal(plan?.startTime, plan?.endTime);
  assert.equal(plan?.inputTokens, undefined);
  assert.equal(attribute(answer, REPLAY_MODE_ATTRIBUTE), "live");
  assert.equal(attribute(only(spans, "get_weather"), REPLAY_MODE_ATTRIBUTE), "live");
  assert.equal(attribute(only(spans, "send_email"), REPLAY_MODE_ATTRIBUTE), "cached");
  assert.equal(attribute(plan, REPLAY_SOURCE_TRACE_ATTRIBUTE), undefined);
});

test("a served step that failed throws the recorded error again", async () => {
  const source = await recordWeather();
  const { at } = createTestTrace();
  const agent = weatherAgent(at, { weather: () => "never called" });

  const result = await at.replay({ cassette: source.cassette, fromSpanId: source.answer.spanId }, () =>
    agent.run(QUESTION),
  );

  assert.deepEqual(result.outcome, { ok: true, value: "It is sunny" });
  assert.deepEqual(agent.calls, { chat: 1, weather: 0, email: 0, notify: 0 });
  assert.deepEqual(result.divergences, []);
  const [error] = agent.errors;
  assert.ok(error instanceof Error);
  assert.equal(error.name, "TimeoutError");
  assert.equal(error.message, "weather API timed out");
  assert.equal(error.stack, source.failed.error?.stack);
  assert.equal(Reflect.get(error, "agenttraceReplayed"), true);
  assert.ok(Object.keys(error).includes("agenttraceReplayed"));
});

test("after the replay point, a tool with a new input is blocked unless it is in liveTools", async () => {
  const source = await recordWeather();

  const blocked = createTestTrace();
  const agent = weatherAgent(blocked.at, { weather: () => "rainy" });
  const result = await blocked.at.replay(
    { cassette: source.cassette, fromSpanId: source.failed.spanId },
    () => agent.run(QUESTION),
  );
  assert.equal(result.outcome.ok, false);
  const error = result.outcome.ok ? undefined : result.outcome.error;
  assert.ok(error instanceof ReplayBlockedError);
  assert.equal(error.toolName, "send_email");
  assert.equal(error.message, "tool send_email would run live with new input; add it to liveTools to allow");
  assert.equal(agent.calls.email, 0);
  assert.deepEqual(result.calls, { cached: 1, live: 3, blocked: 1 });
  // The answer's prompt changed: a divergence after the replay point is
  // recorded, never thrown, and the LLM ran live.
  assert.deepEqual(
    result.divergences.map((divergence) => [divergence.kind, divergence.region, divergence.name]),
    [
      ["input_mismatch", "after", "chat"],
      ["input_mismatch", "after", "send_email"],
      ["missing_call", "after", "get_weather"],
    ],
  );
  const spans = replaySpans(await blocked.sent(), result);
  const email = only(spans, "send_email");
  assert.equal(email.status, "error");
  assert.equal(email.error?.type, "ReplayBlockedError");
  assert.equal(attribute(email, REPLAY_MODE_ATTRIBUTE), "blocked");
  assert.equal(attribute(email, REPLAY_DIVERGENCE_ATTRIBUTE), "input_mismatch");

  for (const liveTools of [["send_email"], "all"] as const) {
    const allowed = createTestTrace();
    const live = weatherAgent(allowed.at, { weather: () => "rainy" });
    const replayed = await allowed.at.replay(
      { cassette: source.cassette, fromSpanId: source.failed.spanId, liveTools },
      () => live.run(QUESTION),
    );
    assert.deepEqual(replayed.outcome, { ok: true, value: "It is rainy" });
    assert.equal(live.calls.email, 1);
    assert.equal(replayed.calls.blocked, 0);
  }
});

test("a tool the recording does not have is blocked after the replay point, a divergence before it", async () => {
  const source = await recordWeather();

  const after = createTestTrace();
  const agent = weatherAgent(after.at, { weather: () => "sunny", notify: true });
  const result = await after.at.replay({ cassette: source.cassette, fromSpanId: source.failed.spanId }, () =>
    agent.run(QUESTION),
  );
  assert.ok(!result.outcome.ok && result.outcome.error instanceof ReplayBlockedError);
  assert.equal(agent.calls.notify, 0);
  // Unmatched after the replay point: not a divergence, but gated.
  assert.deepEqual(
    result.divergences.map((divergence) => divergence.kind),
    ["missing_call"],
  );
  const notify = only(replaySpans(await after.sent(), result), "notify");
  assert.equal(attribute(notify, REPLAY_MODE_ATTRIBUTE), "blocked");
  assert.equal(attribute(notify, REPLAY_SOURCE_SPAN_ATTRIBUTE), undefined);

  const allowed = createTestTrace();
  const live = weatherAgent(allowed.at, { weather: () => "sunny", notify: true });
  const replayed = await allowed.at.replay(
    { cassette: source.cassette, fromSpanId: source.failed.spanId, liveTools: ["notify"] },
    () => live.run(QUESTION),
  );
  assert.deepEqual(replayed.outcome, { ok: true, value: "It is sunny" });
  assert.equal(live.calls.notify, 1);

  const before = createTestTrace();
  const early = weatherAgent(before.at, { weather: () => "sunny", notify: true });
  const fromEmail = await before.at.replay(
    { cassette: source.cassette, fromSpanId: source.email.spanId, liveTools: "all" },
    () => early.run(QUESTION),
  );
  // The replay point (send_email) started before notify: notify is gated, allowed by "all".
  assert.deepEqual(fromEmail.outcome, { ok: true, value: "It is sunny" });
  assert.equal(early.calls.notify, 1);
});

// ---------------------------------------------------------------------
// Divergences
// ---------------------------------------------------------------------

test("a call before the replay point with another input throws ReplayDivergenceError by default", async () => {
  const source = await recordWeather();
  const { at, sent } = createTestTrace();
  const agent = weatherAgent(at, { weather: () => "sunny", plan: "plan differently" });

  const result = await at.replay({ cassette: source.cassette, fromSpanId: source.failed.spanId }, () =>
    agent.run(QUESTION),
  );

  assert.equal(result.outcome.ok, false);
  const error = result.outcome.ok ? undefined : result.outcome.error;
  assert.ok(error instanceof ReplayDivergenceError);
  assert.equal(error.divergence.kind, "input_mismatch");
  assert.equal(error.divergence.sourceSpanId, source.plan.spanId);
  assert.deepEqual(agent.calls, { chat: 0, weather: 0, email: 0, notify: 0 });
  assert.equal(result.reachedReplayPoint, false);
  // The calls the thrown divergence kept from running are missing, each
  // placed where it was recorded; the replay point is reported on its own.
  assert.equal(error.divergence.region, "before");
  assert.deepEqual(
    result.divergences.map((divergence) => [divergence.kind, divergence.region, divergence.name]),
    [
      ["input_mismatch", "before", "chat"],
      ["missing_call", "after", "get_weather"],
      ["missing_call", "after", "chat"],
      ["missing_call", "after", "send_email"],
      ["replay_point_not_reached", "point", "get_weather"],
    ],
  );
  const chat = only(replaySpans(await sent(), result), "chat");
  assert.equal(attribute(chat, REPLAY_MODE_ATTRIBUTE), "blocked");
  assert.equal(attribute(chat, REPLAY_DIVERGENCE_ATTRIBUTE), "input_mismatch");
  assert.equal(chat.error?.type, "ReplayDivergenceError");
});

test('onDivergence "live" runs a diverging call live instead of serving another input\'s recording', async () => {
  const source = await recordWeather();
  const { at } = createTestTrace();
  const agent = weatherAgent(at, { weather: () => "sunny", plan: "plan differently" });

  const result = await at.replay(
    { cassette: source.cassette, fromSpanId: source.failed.spanId, onDivergence: "live" },
    () => agent.run(QUESTION),
  );

  assert.deepEqual(result.outcome, { ok: true, value: "It is sunny" });
  assert.deepEqual(agent.calls, { chat: 2, weather: 1, email: 0, notify: 0 });
  assert.equal(result.steps[1]?.mode, "live");
  assert.deepEqual(
    result.divergences.map((divergence) => divergence.kind),
    ["input_mismatch", "missing_call"],
  );
});

test("an extra call before the replay point is an unexpected_call", async () => {
  const source = await recordWeather();
  const strict = createTestTrace();
  const agent = weatherAgent(strict.at, { weather: () => "sunny", extraLookup: true });
  const result = await strict.at.replay(
    { cassette: source.cassette, fromSpanId: source.failed.spanId },
    () => agent.run(QUESTION),
  );
  assert.ok(!result.outcome.ok && result.outcome.error instanceof ReplayDivergenceError);
  assert.equal(result.divergences[0]?.kind, "unexpected_call");
  assert.equal(result.divergences[0]?.name, "lookup");
  assert.equal(result.divergences[0]?.sourceSpanId, undefined);

  const lenient = createTestTrace();
  const live = weatherAgent(lenient.at, { weather: () => "sunny", extraLookup: true });
  const replayed = await lenient.at.replay(
    { cassette: source.cassette, fromSpanId: source.failed.spanId, onDivergence: "live" },
    () => live.run(QUESTION),
  );
  assert.deepEqual(replayed.outcome, { ok: true, value: "It is sunny" });
  assert.equal(replayed.steps.find((step) => step.name === "lookup")?.sourceSpanId, null);
});

test("a changed input at the replay point is a divergence of region point, and runs live", async () => {
  const source = await recordWeather();
  const { at } = createTestTrace();
  const agent = weatherAgent(at, { weather: (_city, attempt) => (attempt === 0 ? "timeout" : "rainy"), plan: "plan: something else" });

  const result = await at.replay({ cassette: source.cassette, fromSpanId: source.plan.spanId }, () => agent.run(QUESTION));
  assert.equal(result.reachedReplayPoint, true);
  assert.equal(agent.calls.chat > 0, true, "the replay point ran live");
  const [first] = result.divergences;
  assert.deepEqual([first?.kind, first?.region, first?.sourceSpanId], ["input_mismatch", "point", source.plan.spanId]);
  assert.equal(
    result.divergences.some((divergence) => divergence.region === "before"),
    false,
    "nothing diverged before the replay point",
  );
});

test("a root with another name, a second trace and an unreached replay point are divergences", async () => {
  const source = await recordWeather();
  const { at, sent } = createTestTrace();

  const renamed = await at.replay({ cassette: source.cassette, fromSpanId: source.failed.spanId }, () =>
    at.trace("other", () => 1),
  );
  assert.ok(!renamed.outcome.ok && renamed.outcome.error instanceof ReplayDivergenceError);
  assert.deepEqual(
    renamed.divergences.map((divergence) => [divergence.kind, divergence.region]),
    [
      ["name_mismatch", "before"],
      ["replay_point_not_reached", "point"],
    ],
  );

  const lenient = await at.replay(
    { cassette: source.cassette, fromSpanId: source.failed.spanId, onDivergence: "live" },
    async () => {
      await at.trace("other", () => 1);
      await at.trace("second", () => 2);
      return "done";
    },
  );
  assert.deepEqual(lenient.outcome, { ok: true, value: "done" });
  assert.deepEqual(
    lenient.divergences.map((divergence) => [divergence.kind, divergence.name]),
    [
      ["name_mismatch", "other"],
      ["unexpected_trace", "second"],
      ["missing_call", "chat"],
      ["missing_call", "get_weather"],
      ["missing_call", "chat"],
      ["missing_call", "send_email"],
      ["replay_point_not_reached", "get_weather"],
    ],
  );
  // The second trace is a normal trace: no replay attributes.
  const second = only(await sent(), "second");
  assert.notEqual(second.traceId, lenient.traceId);
  assert.equal(attribute(second, REPLAY_MODE_ATTRIBUTE), undefined);

  const nothing = await at.replay({ cassette: source.cassette, fromSpanId: source.failed.spanId }, () => 42);
  assert.deepEqual(nothing.outcome, { ok: true, value: 42 });
  assert.equal(nothing.traceId, ZERO_TRACE_ID);
  assert.deepEqual(
    nothing.divergences.map((divergence) => divergence.kind),
    ["missing_call", "replay_point_not_reached"],
  );
});

// ---------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------

test("calls are matched by input, not order, and an equal input through JSON storage still matches", async () => {
  const cities = ["Paris", "London"];
  const build = (at: AgentTrace, order: readonly string[], spy: { count: number }) => {
    const lookup = at.wrap(
      async (query: { city: string; units: { temp: string; precision: number }; note: string }) => {
        spy.count += 1;
        return `${query.city}: ${query.units.temp}`;
      },
      { name: "lookup", kind: "tool" },
    );
    return () =>
      at.trace("agent", async () => {
        const answers: string[] = [];
        for (const city of order) {
          // Keys in another order on replay; 1.0, unicode and NUL survive storage.
          const query =
            order === cities
              ? { city, units: { temp: "C", precision: 1.0 }, note: "héllo \u0000 😀 \ud800" }
              : { note: "héllo \u0000 😀 \ud800", units: { precision: 1, temp: "C" }, city };
          answers.push(await lookup(query));
        }
        return at.span("finish", () => answers.join("; "));
      });
  };

  const recorder = createTestTrace();
  await build(recorder.at, cities, { count: 0 })();
  const cassette = toCassette(await recorder.sent());
  const finish = cassette.spans.find((span) => span.name === "finish") as CassetteSpan;

  const { at } = createTestTrace();
  const spy = { count: 0 };
  const result = await at.replay({ cassette, fromSpanId: finish.spanId }, build(at, ["London", "Paris"], spy));
  assert.deepEqual(result.outcome, { ok: true, value: "London: C; Paris: C" });
  assert.equal(spy.count, 0);
  assert.deepEqual(result.divergences, []);
  assert.equal(result.inputsVerified, true);
});

test("a truncated input matches by the sha256 of its whole value", async () => {
  const big = { text: "x".repeat(6000), list: [1.5, 2, 3] };
  const build = (at: AgentTrace, input: unknown, spy: { count: number }) => {
    const summarize = at.wrap(
      async (_doc: unknown) => {
        spy.count += 1;
        return "summary";
      },
      { name: "summarize", kind: "tool" },
    );
    return () =>
      at.trace("agent", async () => {
        const summary = await summarize(input);
        return at.span("finish", () => summary);
      });
  };

  const recorder = createTestTrace({ maxPayloadBytes: 2048 });
  await build(recorder.at, big, { count: 0 })();
  const cassette = toCassette(await recorder.sent());
  const recorded = cassette.spans.find((span) => span.name === "summarize") as CassetteSpan;
  const marker = (recorded.input as { [key: string]: unknown })["sha256"];
  assert.match(String(marker), /^[0-9a-f]{64}$/);
  const finish = cassette.spans.find((span) => span.name === "finish") as CassetteSpan;

  const same = createTestTrace({ maxPayloadBytes: 2048 });
  const spy = { count: 0 };
  const result = await same.at.replay(
    { cassette, fromSpanId: finish.spanId },
    build(same.at, { list: [1.5, 2, 3], text: "x".repeat(6000) }, spy),
  );
  assert.deepEqual(result.outcome, { ok: true, value: "summary" });
  assert.equal(spy.count, 0);
  assert.deepEqual(result.divergences, []);
  assert.equal(result.inputsVerified, true);

  const other = createTestTrace({ maxPayloadBytes: 2048 });
  const changed = await other.at.replay(
    { cassette, fromSpanId: finish.spanId },
    build(other.at, { text: `${"x".repeat(5999)}y`, list: [1.5, 2, 3] }, { count: 0 }),
  );
  assert.equal(changed.divergences[0]?.kind, "input_mismatch");
});

test("an input too large to hash, or a replay without captureContent, matches by kind and name only", async () => {
  const build = (at: AgentTrace, input: string) => {
    const summarize = at.wrap(async (_doc: string) => "summary", { name: "summarize", kind: "tool" });
    return () =>
      at.trace("agent", async () => {
        await summarize(input);
        return at.span("finish", () => "done");
      });
  };

  const recorder = createTestTrace({ maxPayloadBytes: 1024 });
  await build(recorder.at, "x".repeat(20_000))();
  const cassette = toCassette(await recorder.sent());
  const recorded = cassette.spans.find((span) => span.name === "summarize") as CassetteSpan;
  assert.equal((recorded.input as { [key: string]: unknown })["sha256"], undefined);
  const finish = cassette.spans.find((span) => span.name === "finish") as CassetteSpan;

  const unhashed = createTestTrace({ maxPayloadBytes: 1024 });
  const result = await unhashed.at.replay({ cassette, fromSpanId: finish.spanId }, build(unhashed.at, "different"));
  assert.deepEqual(result.outcome, { ok: true, value: "done" });
  assert.deepEqual(result.divergences, []);
  assert.equal(result.inputsVerified, false);
  assert.equal(result.steps[1]?.mode, "cached");

  const source = await recordWeather();
  const blind = createTestTrace({ captureContent: false });
  const agent = weatherAgent(blind.at, { weather: () => "sunny", plan: "would mismatch" });
  const replayed = await blind.at.replay(
    { cassette: source.cassette, fromSpanId: source.failed.spanId, liveTools: "all" },
    () => agent.run(QUESTION),
  );
  assert.deepEqual(replayed.outcome, { ok: true, value: "It is sunny" });
  assert.equal(replayed.inputsVerified, false);
  assert.equal(agent.calls.chat, 1);
  const spans = replaySpans(await blind.sent(), replayed);
  assert.ok(spans.every((span) => span.input === undefined && span.output === undefined));
});

// ---------------------------------------------------------------------
// What is served, and how
// ---------------------------------------------------------------------

test("a served synchronous function returns synchronously; an async one returns a promise", async () => {
  const build = (at: AgentTrace, spy: { count: number }, seen: string[]) => {
    const add = at.wrap(
      (a: number, b: number) => {
        spy.count += 1;
        return a + b;
      },
      { name: "add", kind: "tool" },
    );
    const fail = at.wrap(
      (): number => {
        spy.count += 1;
        throw new RangeError("bad");
      },
      { name: "fail", kind: "tool" },
    );
    const fetchIt = at.wrap(
      async () => {
        spy.count += 1;
        return "fetched";
      },
      { name: "fetch_it", kind: "retrieval" },
    );
    return () =>
      at.trace("agent", async () => {
        const sum = add(1, 2);
        seen.push(typeof sum);
        try {
          fail();
        } catch (error) {
          seen.push(error instanceof Error ? error.name : "?");
        }
        const pending = fetchIt();
        seen.push(pending instanceof Promise ? "promise" : typeof pending);
        await pending;
        return at.span("finish", () => sum);
      });
  };

  const recorder = createTestTrace();
  await build(recorder.at, { count: 0 }, [])();
  const cassette = toCassette(await recorder.sent());
  const finish = cassette.spans.find((span) => span.name === "finish") as CassetteSpan;

  const { at } = createTestTrace();
  const spy = { count: 0 };
  const seen: string[] = [];
  const result = await at.replay({ cassette, fromSpanId: finish.spanId }, build(at, spy, seen));
  assert.deepEqual(result.outcome, { ok: true, value: 3 });
  assert.equal(spy.count, 0);
  assert.deepEqual(seen, ["number", "RangeError", "promise"]);
});

test('replay: "rerun" runs a tool again before the replay point, "cache" serves a function', async () => {
  const build = (at: AgentTrace, spy: { tool: number; fn: number }) =>
    () =>
      at.trace("agent", async () => {
        await at.span("read_clock", { kind: "tool", replay: "rerun" }, () => {
          spy.tool += 1;
          return "12:00";
        });
        const parsed = await at.span("parse", { replay: "cache", input: "doc" }, () => {
          spy.fn += 1;
          return { pages: 3 };
        });
        await at.span("plain", () => {
          spy.fn += 1;
        });
        return at.span("finish", () => parsed);
      });

  const recorder = createTestTrace();
  await build(recorder.at, { tool: 0, fn: 0 })();
  const cassette = toCassette(await recorder.sent());
  const finish = cassette.spans.find((span) => span.name === "finish") as CassetteSpan;

  const { at } = createTestTrace();
  const spy = { tool: 0, fn: 0 };
  const result = await at.replay({ cassette, fromSpanId: finish.spanId }, build(at, spy));
  assert.deepEqual(result.outcome, { ok: true, value: { pages: 3 } });
  // read_clock reran, parse was served, plain (a function) reran.
  assert.deepEqual(spy, { tool: 1, fn: 1 });
  assert.deepEqual(
    result.steps.map((step) => [step.name, step.mode]),
    [
      ["agent", "live"],
      ["read_clock", "live"],
      ["parse", "cached"],
      ["plain", "live"],
      ["finish", "live"],
    ],
  );
});

test("a served span's subtree is skipped, and its children are not missing calls", async () => {
  const build = (at: AgentTrace, spy: { count: number }) =>
    () =>
      at.trace("agent", async () => {
        const found = await at.span("search", { kind: "retrieval" }, async () => {
          spy.count += 1;
          await at.span("embed", { kind: "llm" }, () => [0.1, 0.2]);
          return ["doc-1"];
        });
        return at.span("finish", () => found);
      });

  const recorder = createTestTrace();
  await build(recorder.at, { count: 0 })();
  const cassette = toCassette(await recorder.sent());
  const finish = cassette.spans.find((span) => span.name === "finish") as CassetteSpan;

  const { at } = createTestTrace();
  const spy = { count: 0 };
  const result = await at.replay({ cassette, fromSpanId: finish.spanId }, build(at, spy));
  assert.deepEqual(result.outcome, { ok: true, value: ["doc-1"] });
  assert.equal(spy.count, 0);
  assert.deepEqual(result.divergences, []);
  assert.equal(result.steps.length, 3);
});

// ---------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------

test("at.replay rejects with ReplaySetupError, before fn runs, for bad options", async () => {
  const source = await recordWeather();
  const { at } = createTestTrace();
  let ran = 0;
  const fn = () => {
    ran += 1;
  };
  const bad: unknown[] = [
    { fromSpanId: source.failed.spanId },
    { cassette: source.cassette, sourceTraceId: source.cassette.trace.traceId, fromSpanId: source.failed.spanId },
    { sourceTraceId: "not-a-trace", fromSpanId: source.failed.spanId },
    // No fromSpanId is a full replay; one that is not a string is a mistake.
    { cassette: source.cassette, fromSpanId: 42 },
    { cassette: source.cassette, fromSpanId: source.failed.spanId, liveTools: "send_email" },
    { cassette: source.cassette, fromSpanId: source.failed.spanId, liveTools: [1] },
    { cassette: source.cassette, fromSpanId: source.failed.spanId, onDivergence: "ignore" },
    null,
  ];
  for (const options of bad) {
    await rejectsWithSetup(at.replay(options as ReplayOptions, fn), "invalid_options");
  }
  await rejectsWithSetup(
    at.replay({ cassette: source.cassette, fromSpanId: source.failed.spanId }, "nope" as unknown as () => void),
    "invalid_options",
  );
  await rejectsWithSetup(at.replay({ cassette: source.cassette, fromSpanId: "f".repeat(16) }, fn), "span_not_found");
  await rejectsWithSetup(at.replay({ cassette: source.cassette, fromSpanId: "nope" }, fn), "span_not_found");
  await rejectsWithSetup(
    at.replay({ cassette: { ...source.cassette, version: 2 } as unknown as Cassette, fromSpanId: "f".repeat(16) }, fn),
    "invalid_cassette",
  );
  assert.equal(ran, 0);
});

test("a cassette is validated: shape, ids, sequences and a root", async () => {
  const source = await recordWeather();
  const { at } = createTestTrace();
  const fn = () => {};
  const fromSpanId = source.failed.spanId;
  const withSpans = (spans: unknown[]) => ({ ...source.cassette, spans }) as unknown as Cassette;
  const first = source.cassette.spans[0] as CassetteSpan;

  const invalid: Array<[unknown, RegExp]> = [
    ["text", /not an object/],
    [{ ...source.cassette, format: "other" }, /format/],
    [{ ...source.cassette, trace: { traceId: "x", name: "a" } }, /traceId/],
    [withSpans([]), /non-empty/],
    [withSpans([{ ...first, spanId: "XYZ" }]), /spans\[0\]\.spanId/],
    [withSpans([{ ...first, kind: "robot" }]), /spans\[0\]\.kind/],
    [withSpans([{ ...first, sequence: -1 }]), /spans\[0\]\.sequence/],
    [withSpans([{ ...first, status: "error" }]), /spans\[0\]\.error/],
    [withSpans([first, first]), /appears twice/],
    [withSpans([{ ...first, parentSpanId: "a".repeat(16) }]), /no span is a root/],
  ];
  for (const [cassette, message] of invalid) {
    const error = await rejectsWithSetup(at.replay({ cassette: cassette as Cassette, fromSpanId }, fn), "invalid_cassette");
    assert.match(error.message, message);
  }
});

test("recordings that cannot be served fail setup as not_replayable, naming the spans", async () => {
  const build = (at: AgentTrace) => () =>
    at.trace("agent", async () => {
      await at.span("pick", { kind: "tool" }, (span) => {
        span.setOutput("what was recorded");
        return "what the caller got";
      });
      await at.span("dump", { kind: "tool" }, () => "y".repeat(5000));
      await at.span("broken", { kind: "tool" }, () => {
        throw new Error("down");
      }).catch(() => undefined);
      return at.span("finish", () => "done");
    });

  const recorder = createTestTrace({ maxPayloadBytes: 1024 });
  await build(recorder.at)();
  const spans = await recorder.sent();
  assert.equal(attribute(only(spans, "pick"), OUTPUT_SOURCE_ATTRIBUTE), "set_output");
  const cassette = toCassette(spans);
  const id = (name: string) => (cassette.spans.find((span) => span.name === name) as CassetteSpan).spanId;

  const { at } = createTestTrace();
  let ran = 0;
  const error = await rejectsWithSetup(
    at.replay({ cassette, fromSpanId: id("finish") }, () => {
      ran += 1;
    }),
    "not_replayable",
  );
  // The failed tool needs no output: its error is thrown again.
  assert.deepEqual(error.spanIds, [id("pick"), id("dump")]);
  assert.match(error.message, /setOutput/);
  assert.match(error.message, /maxPayloadBytes/);
  assert.equal(ran, 0);

  // From "pick" on, nothing before needs serving. After the replay point
  // "dump" has no usable recording to serve, so the gate needs it allowed.
  const ok = await at.replay({ cassette, fromSpanId: id("pick"), liveTools: ["dump"] }, build(at));
  assert.deepEqual(ok.outcome, { ok: true, value: "done" });
});

test("a recording made without captureContent cannot serve, but can replay from its first call", async () => {
  const source = await recordWeather({ captureContent: false });
  const { at } = createTestTrace();
  await rejectsWithSetup(
    at.replay({ cassette: source.cassette, fromSpanId: source.failed.spanId }, () => {}),
    "not_replayable",
  );
  const agent = weatherAgent(at, { weather: () => "sunny" });
  const result = await at.replay(
    { cassette: source.cassette, fromSpanId: source.plan.spanId, liveTools: "all" },
    () => agent.run(QUESTION),
  );
  assert.deepEqual(result.outcome, { ok: true, value: "It is sunny" });
  assert.equal(result.inputsVerified, false);
  assert.deepEqual(agent.calls, { chat: 2, weather: 1, email: 1, notify: 0 });
});

test("at.replay inside a trace replays as a trace of its own", async () => {
  const source = await recordWeather();
  const { at, sent } = createTestTrace();
  const result = await at.trace("harness", () =>
    at.replay({ cassette: source.cassette, fromSpanId: source.failed.spanId }, () =>
      at.span("agent", { input: { question: QUESTION } }, () => "ran"),
    ),
  );
  assert.deepEqual(result.outcome, { ok: true, value: "ran" });
  const spans = await sent();
  const harness = only(spans, "harness");
  const root = spans.find((span) => span.traceId === result.traceId && span.name === "agent");
  assert.ok(root !== undefined);
  assert.notEqual(root.traceId, harness.traceId);
  assert.equal(root.parentSpanId, undefined);
  assert.equal(attribute(root, REPLAY_SOURCE_TRACE_ATTRIBUTE), source.cassette.trace.traceId);
});

test("at.replay inside a replay rejects with nested_replay", async () => {
  const source = await recordWeather();
  const { at } = createTestTrace();
  const agent = weatherAgent(at, { weather: () => "sunny" });
  const result = await at.replay(
    { cassette: source.cassette, fromSpanId: source.failed.spanId },
    async () => {
      const inner = at.replay({ cassette: source.cassette, fromSpanId: source.failed.spanId }, () => 1);
      await rejectsWithSetup(inner, "nested_replay");
      return agent.run(QUESTION);
    },
  );
  assert.deepEqual(result.outcome, { ok: true, value: "It is sunny" });
});

test("a cassette replay needs no server: spans are matched but not sent", async () => {
  const source = await recordWeather();
  const transport = new FakeFetch();
  const at = createAgentTraceWith(
    { fetch: transport.fetch, logger: () => {} },
    { env: {}, onBeforeExit: () => () => {} },
  );
  const agent = weatherAgent(at, { weather: () => "sunny" });
  const result = await at.replay({ cassette: source.cassette, fromSpanId: source.failed.spanId }, () =>
    agent.run(QUESTION),
  );
  await at.flush();
  assert.deepEqual(result.outcome, { ok: true, value: "It is sunny" });
  assert.deepEqual(agent.calls, { chat: 1, weather: 1, email: 0, notify: 0 });
  assert.match(result.traceId, /^[0-9a-f]{32}$/);
  assert.notEqual(result.traceId, ZERO_TRACE_ID);
  assert.equal(transport.requests.length, 0);

  // Outside a replay the disabled SDK still records nothing.
  await agent.run(QUESTION);
  await at.flush();
  assert.equal(transport.requests.length, 0);

  await rejectsWithSetup(
    at.replay({ sourceTraceId: source.cassette.trace.traceId, fromSpanId: source.failed.spanId }, () => {}),
    "no_server",
  );
});

test("sourceTraceId downloads the cassette, and server answers map to setup errors", async () => {
  const source = await recordWeather();
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  type Answer = { status: number; body: string } | Error;
  let answer: Answer = { status: 200, body: JSON.stringify(source.cassette) };
  const fetchCassette: CassetteFetch = async (url, init) => {
    requests.push({ url, headers: init.headers });
    if (answer instanceof Error) {
      throw answer;
    }
    const { status, body } = answer;
    return { status, text: async () => body };
  };
  const { at } = createTestTrace({}, { fetchCassette });
  const agent = weatherAgent(at, { weather: () => "sunny" });
  const options = { sourceTraceId: source.cassette.trace.traceId, fromSpanId: source.failed.spanId };

  const result = await at.replay(options, () => agent.run(QUESTION));
  assert.deepEqual(result.outcome, { ok: true, value: "It is sunny" });
  assert.equal(requests[0]?.url, `http://agenttrace.test/v1/traces/${source.cassette.trace.traceId}/cassette`);
  assert.equal(requests[0]?.headers.authorization, "Bearer at_test_key");

  const errorBody = (code: string, message: string) => JSON.stringify({ error: { code, message } });
  const cases: Array<[Answer, string, RegExp]> = [
    [{ status: 401, body: errorBody("UNAUTHORIZED", "bad key") }, "unauthorized", /bad key/],
    [{ status: 403, body: "" }, "unauthorized", /403/],
    [{ status: 404, body: errorBody("NOT_FOUND", "no trace") }, "cassette_not_found", /no trace/],
    [{ status: 409, body: errorBody("trace_incomplete", "no root yet") }, "not_replayable", /trace_incomplete/],
    [{ status: 503, body: "" }, "no_server", /503/],
    [{ status: 200, body: "{not json" }, "invalid_cassette", /not valid JSON/],
    [{ status: 200, body: "{}" }, "invalid_cassette", /format/],
    [new TypeError("fetch failed"), "no_server", /fetch failed/],
  ];
  for (const [reply, code, message] of cases) {
    answer = reply;
    const error = await rejectsWithSetup(at.replay(options, () => {}), code);
    assert.match(error.message, message);
  }
});

// ---------------------------------------------------------------------
// Recording mode
// ---------------------------------------------------------------------

test("setOutput marks the span's output source, only when content is captured", async () => {
  const captured = createTestTrace();
  await captured.at.span("chosen", (span) => {
    span.setOutput({ pick: 1 });
    return "returned";
  });
  await captured.at.span("returned", () => "value");
  const spans = await captured.sent();
  assert.equal(attribute(only(spans, "chosen"), OUTPUT_SOURCE_ATTRIBUTE), "set_output");
  assert.equal(only(spans, "returned").attributes, undefined);

  const blind = createTestTrace({ captureContent: false });
  await blind.at.span("chosen", (span) => span.setOutput("secret"));
  assert.equal(only(await blind.sent(), "chosen").attributes, undefined);
});

// ---------------------------------------------------------------------
// Full replay, and at.record
// ---------------------------------------------------------------------

/** An AgentTrace with no API key: nothing is sent. */
function keyless(): AgentTrace {
  return createAgentTraceWith({ logger: () => {} }, { env: {}, onBeforeExit: () => () => {} });
}

test("a full replay (no fromSpanId) serves every recorded call and runs the agent again", async () => {
  const source = await recordWeather();
  const at = keyless();
  const agent = weatherAgent(at, {
    weather: () => {
      throw new Error("the tool must not run");
    },
  });

  const result = await at.replay({ cassette: source.cassette }, () => agent.run(QUESTION));

  assert.deepEqual(result.outcome, { ok: true, value: source.root.output });
  assert.equal(result.fromSpanId, null);
  assert.equal(result.reachedReplayPoint, null);
  assert.deepEqual(result.divergences, []);
  assert.deepEqual(agent.calls, { chat: 0, weather: 0, email: 0, notify: 0 });
  assert.deepEqual(
    result.steps.map((step) => [step.name, step.mode]),
    [
      ["agent", "live"],
      ["chat", "cached"],
      ["get_weather", "cached"],
      ["get_weather", "cached"],
      ["chat", "cached"],
      ["send_email", "cached"],
    ],
  );
});

test("in a full replay, every divergence is before", async () => {
  const source = await recordWeather();
  const at = keyless();
  const agent = weatherAgent(at, { weather: () => "sunny", plan: "plan: something else" });

  const result = await at.replay({ cassette: source.cassette, onDivergence: "live" }, () => agent.run(QUESTION));

  assert.equal(result.outcome.ok, true);
  assert.deepEqual(
    result.divergences.map((divergence) => [divergence.kind, divergence.region, divergence.name]),
    [["input_mismatch", "before", "chat"]],
  );
});

test("at.record returns the first trace fn started as a cassette, without an API key", async () => {
  const at = keyless();
  const recorded = await at.record(() => weatherAgent(at, { weather: timeoutOnFirstCall }).run(QUESTION));

  assert.equal(recorded.outcome.ok, true);
  assert.equal(recorded.cassette.trace.traceId, recorded.traceId);
  assert.equal(recorded.cassette.trace.name, "agent");
  assert.equal(recorded.cassette.trace.status, "ok");
  assert.equal(recorded.cassette.trace.spanCount, 6);
  assert.deepEqual(
    recorded.cassette.spans.map((span) => [span.sequence, span.name, span.status]),
    [
      [0, "agent", "ok"],
      [1, "chat", "ok"],
      [2, "get_weather", "error"],
      [3, "get_weather", "ok"],
      [4, "chat", "ok"],
      [5, "send_email", "ok"],
    ],
  );
  // Recording changes nothing: the error was the tool's own.
  assert.equal(recorded.cassette.spans[2]?.error?.type, "TimeoutError");

  // The cassette replays offline.
  const agent = weatherAgent(at, { weather: () => "never" });
  const replay = await at.replay({ cassette: recorded.cassette }, () => agent.run(QUESTION));
  assert.deepEqual(replay.divergences, []);
  assert.deepEqual(replay.outcome, recorded.outcome);
  assert.equal(agent.calls.weather, 0);
});

test("at.record waits for spans that end after fn returned", async () => {
  const at = keyless();
  let release = () => {};
  const recording = at.record(() =>
    at.trace("agent", () => {
      void at.span("late", () => new Promise<void>((resolve) => (release = resolve)));
      return "returned early";
    }),
  );
  setImmediate(() => release());
  const recorded = await recording;
  assert.deepEqual(recorded.outcome, { ok: true, value: "returned early" });
  assert.deepEqual(
    recorded.cassette.spans.map((span) => span.name),
    ["agent", "late"],
  );
});

test("at.record rejects when fn starts no trace, and inside a replay", async () => {
  const at = keyless();
  await rejectsWithSetup(at.record(() => "no trace"), "invalid_cassette");
  const source = await recordWeather();
  const result = await at.replay({ cassette: source.cassette, onDivergence: "live" }, () =>
    at.trace("agent", { input: { question: QUESTION } }, () => rejectsWithSetup(at.record(() => 1), "nested_replay")),
  );
  assert.equal(result.outcome.ok, true);
});

test("binary inputs: matched by their sha256, and by length in a recording from before the hash", async () => {
  const build = (at: AgentTrace, image: Buffer, spy: { count: number }) => {
    const describe = at.wrap(
      async (_image: Buffer) => {
        spy.count += 1;
        return "a cat";
      },
      { name: "describe", kind: "tool" },
    );
    return () => at.trace("agent", { input: { image } }, async () => describe(image));
  };
  const recorder = createTestTrace();
  await build(recorder.at, Buffer.from("cat!"), { count: 0 })();
  const cassette = toCassette(await recorder.sent());
  // The same recording as the SDK wrote it before binary hashes: "[Binary N bytes]".
  const legacy = JSON.parse(
    JSON.stringify(cassette).replace(/\[Binary (\d+) bytes sha256:[0-9a-f]{64}\]/g, "[Binary $1 bytes]"),
  ) as Cassette;
  assert.notDeepEqual(legacy, cassette);

  const replay = async (recording: Cassette, image: Buffer) => {
    const { at } = createTestTrace();
    const spy = { count: 0 };
    const result = await at.replay({ cassette: recording, onDivergence: "live" }, build(at, image, spy));
    return { result, live: spy.count };
  };

  const same = await replay(cassette, Buffer.from("cat!"));
  assert.deepEqual(same.result.divergences, []);
  assert.equal(same.live, 0);
  assert.equal(same.result.inputsVerified, true);

  // Same length, other bytes: no longer taken for the recorded call.
  const other = await replay(cassette, Buffer.from("dog!"));
  assert.deepEqual(
    other.result.divergences.map((d) => d.kind),
    ["input_mismatch", "input_mismatch"],
  );

  // An old recording still replays without input_mismatch, by length.
  const old = await replay(legacy, Buffer.from("dog!"));
  assert.deepEqual(old.result.divergences, []);
  assert.equal(old.live, 0);
  assert.equal(old.result.inputsVerified, true);
  const otherLength = await replay(legacy, Buffer.from("horse"));
  assert.ok(otherLength.result.divergences.some((d) => d.kind === "input_mismatch"));
});
