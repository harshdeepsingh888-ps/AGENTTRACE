import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import {
  createAgentTrace,
  ReplayBlockedError,
  type AgentTrace,
  type JsonValue,
  type ReplayResult,
} from "@agenttrace/sdk";

import type {
  Cassette,
  SpanOutlineNode,
  TraceDiff,
  TraceOutline,
  TracePage,
} from "../../../packages/server/src/modules/tracing/types";
import { createFixedWeatherApi, createWeatherApi, MODEL, runAgent, type WeatherApi } from "../src/agent";
import type { ChatClient } from "../src/chat";
import { createFakeOpenAI, FAKE_USAGE } from "../src/fake-openai";
import { SKIP_REASON, startTestServer, TEST_DATABASE_URL, type TestServer } from "./harness";

/** A weather API that counts its calls. */
function spied(api: WeatherApi): { api: WeatherApi; calls: () => number } {
  let calls = 0;
  return {
    api: (city) => {
      calls += 1;
      return api(city);
    },
    calls: () => calls,
  };
}

/** The fake model, asking for the weather in another city than the question names. */
function askingFor(city: string): ChatClient {
  const inner = createFakeOpenAI();
  return {
    chat: {
      completions: {
        async create(request) {
          const response = await inner.chat.completions.create(request);
          for (const choice of response.choices) {
            for (const call of choice.message.tool_calls ?? []) {
              call.function.arguments = JSON.stringify({ city });
            }
          }
          return response;
        },
      },
    },
  };
}

function stepsOf(result: ReplayResult<unknown>): Array<[string, string, string, string | null]> {
  return result.steps.map((step) => [step.kind, step.name, step.mode, step.status]);
}

describe("replay, end to end", { skip: TEST_DATABASE_URL === undefined ? SKIP_REASON : false }, () => {
  let server: TestServer;

  before(async () => {
    server = await startTestServer(TEST_DATABASE_URL ?? "");
  });

  after(async () => {
    await server?.close();
  });

  function agentTrace(options: { maxPayloadBytes?: number } = {}): AgentTrace {
    return createAgentTrace({ apiKey: server.apiKey, baseUrl: server.baseUrl, ...options });
  }

  /** Records the example agent as it is, its weather API timing out once. */
  async function record(): Promise<{ traceId: string; root: SpanOutlineNode; children: SpanOutlineNode[] }> {
    const at = agentTrace();
    const { traceId } = await runAgent(at, createFakeOpenAI());
    await at.shutdown();
    const outline = await server.getJson<TraceOutline>(`/v1/traces/${traceId}?payloads=false`);
    const root = outline.spans[0];
    assert.ok(root !== undefined && outline.spans.length === 1);
    return { traceId, root, children: root.children };
  }

  test("from the failed get_weather with the API fixed: the first LLM call is served, the retry is gone", async () => {
    const source = await record();
    const [llm1, failed, retry, llm2] = source.children;
    assert.ok(llm1 && failed && retry && llm2);

    const at = agentTrace();
    const weather = spied(createFixedWeatherApi());
    const result = await at.replay({ sourceTraceId: source.traceId, fromSpanId: failed.spanId }, () =>
      runAgent(at, createFakeOpenAI(), { weatherApi: weather.api }),
    );
    await at.flush();

    assert.ok(result.outcome.ok);
    assert.equal(result.outcome.value.answer, "It's 14°C with light rain in Oslo, so yes, take an umbrella.");
    assert.deepEqual(stepsOf(result), [
      ["agent", "weather-agent", "live", "ok"],
      ["llm", `chat ${MODEL}`, "cached", "ok"],
      ["tool", "get_weather", "live", "ok"],
      ["llm", `chat ${MODEL}`, "live", "ok"],
    ]);
    assert.deepEqual(
      result.steps.map((step) => step.sourceSpanId),
      [source.root.spanId, llm1.spanId, failed.spanId, llm2.spanId],
    );
    // The tool ran once: at the replay point, nothing before it.
    assert.equal(weather.calls(), 1);
    assert.deepEqual(
      result.divergences.map((divergence) => [divergence.kind, divergence.region, divergence.sourceSpanId]),
      [["missing_call", "after", retry.spanId]],
    );
    assert.equal(result.inputsVerified, true);

    // The replay is stored with its lineage, and listed under its source.
    const replays = await server.getJson<TracePage>(`/v1/traces?replayOf=${source.traceId}`);
    assert.deepEqual(
      replays.traces.map((trace) => [trace.traceId, trace.replayOf]),
      [[result.traceId, { traceId: source.traceId, spanId: failed.spanId }]],
    );

    const diff = await server.getJson<TraceDiff>(`/v1/diff?base=${source.traceId}&head=${result.traceId}`);
    assert.equal(diff.relation, "replay");
    assert.deepEqual(
      diff.rows.map((row) => [row.state, row.base?.spanId ?? null, row.head?.replayMode ?? null, row.changes]),
      [
        ["same", source.root.spanId, "live", []],
        ["cached", llm1.spanId, "cached", []],
        // The failed call recorded no output, so only status and error compare.
        ["changed", failed.spanId, "live", ["status", "error"]],
        ["removed", retry.spanId, null, []],
        ["same", llm2.spanId, "live", []],
      ],
    );
    const changed = diff.rows[2];
    assert.ok(changed !== undefined);
    assert.deepEqual([changed.base?.status, changed.head?.status], ["error", "ok"]);
    assert.equal(diff.summary.firstDivergence, changed.key);
    assert.deepEqual(diff.summary.counts, { same: 2, changed: 1, added: 0, removed: 1, cached: 1, skipped: 0 });
    // What the served call cost when it was recorded.
    assert.deepEqual(
      [diff.summary.saved?.inputTokens, diff.summary.saved?.outputTokens],
      [FAKE_USAGE[0].prompt_tokens, FAKE_USAGE[0].completion_tokens],
    );
    assert.ok((diff.summary.saved?.inputTokens ?? 0) + (diff.summary.saved?.outputTokens ?? 0) > 0);
    // The fake model has no price: unknown, not $0.
    assert.equal(diff.summary.saved?.costUsd, null);
    // The replay spent only on the live LLM call.
    assert.deepEqual(
      [diff.head.inputTokens, diff.head.outputTokens],
      [FAKE_USAGE[1].prompt_tokens, FAKE_USAGE[1].completion_tokens],
    );
  });

  test("from the last LLM call: both get_weather calls are served, the failure included, and no tool runs", async () => {
    const source = await record();
    const llm2 = source.children[3];
    assert.ok(llm2);

    const at = agentTrace();
    const weather = spied(createWeatherApi());
    const result = await at.replay({ sourceTraceId: source.traceId, fromSpanId: llm2.spanId }, () =>
      runAgent(at, createFakeOpenAI(), { weatherApi: weather.api }),
    );
    await at.shutdown();

    assert.ok(result.outcome.ok);
    assert.equal(weather.calls(), 0);
    assert.deepEqual(stepsOf(result), [
      ["agent", "weather-agent", "live", "ok"],
      ["llm", `chat ${MODEL}`, "cached", "ok"],
      ["tool", "get_weather", "cached", "error"],
      ["tool", "get_weather", "cached", "ok"],
      ["llm", `chat ${MODEL}`, "live", "ok"],
    ]);
    // The served get_weather result keeps its key order, so the tool
    // message the agent builds from it is the recorded one, byte for byte.
    assert.deepEqual(result.divergences, []);

    const diff = await server.getJson<TraceDiff>(`/v1/diff?base=${source.traceId}&head=${result.traceId}`);
    assert.deepEqual(
      diff.rows.map((row) => row.state),
      ["same", "cached", "cached", "cached", "same"],
    );
    assert.equal(diff.summary.firstDivergence, null);
  });

  test("after the replay point, a tool whose input changed is blocked unless liveTools allows it", async () => {
    const source = await record();
    const llm1 = source.children[0];
    assert.ok(llm1);

    // The model now asks for Bergen: get_weather's input no longer matches.
    const at = agentTrace();
    const weather = spied(createFixedWeatherApi());
    const blocked = await at.replay({ sourceTraceId: source.traceId, fromSpanId: llm1.spanId }, () =>
      runAgent(at, askingFor("Bergen"), { weatherApi: weather.api }),
    );
    assert.equal(blocked.outcome.ok, false);
    assert.ok(!blocked.outcome.ok && blocked.outcome.error instanceof ReplayBlockedError);
    assert.equal(weather.calls(), 0);
    assert.deepEqual(
      stepsOf(blocked).filter(([kind]) => kind === "tool"),
      [
        ["tool", "get_weather", "blocked", "error"],
        ["tool", "get_weather", "blocked", "error"],
      ],
    );
    assert.equal(blocked.calls.blocked, 2);

    const allowed = await at.replay(
      { sourceTraceId: source.traceId, fromSpanId: llm1.spanId, liveTools: ["get_weather"] },
      () => runAgent(at, askingFor("Bergen"), { weatherApi: weather.api }),
    );
    await at.shutdown();
    assert.ok(allowed.outcome.ok);
    assert.match(allowed.outcome.value.answer, /in Bergen/);
    assert.equal(weather.calls(), 1);
    assert.equal(allowed.calls.blocked, 0);
  });
});

/** The same value with every object's keys in reverse order, all the way down. */
function reversedKeys(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map(reversedKeys);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([key, inner]) => [key, reversedKeys(inner)]),
    );
  }
  return value;
}

const MAX_PAYLOAD_BYTES = 4096;

/** Inputs PostgreSQL stores differently from how they were sent, and the SDK must still match. */
const TRICKY_INPUTS: Record<string, JsonValue> = {
  keys: { zeta: 1, alpha: 2, nested: { b: [1, { y: 1, x: 2 }], a: null, "": "empty key" } },
  unicode: { text: "é 😀 नमस्ते 𝄞 👩‍👩‍👧 ‍ ", "ключ": "值", "🔑": ["🙂", "ü"] },
  nul: { text: "a\u0000b", "k\u0000ey": "\u0000" },
  surrogates: { high: "x\uD800y", low: "\uDC00", cut: "emoji cut \uD83D" },
  floats: [1.0, 2.5, 0.1 + 0.2, 1e21, 1.5e-7, 2 ** 53 + 2, -0, 5e-324, Number.MAX_VALUE, 100.0],
  // Over maxPayloadBytes: recorded as a marker with the whole value's hash.
  truncated: {
    blob: "ü😀".repeat(1500),
    rows: Array.from({ length: 60 }, (_, index) => ({ index, third: index / 3, tag: `row-${index}` })),
  },
};

describe("replay input matching through PostgreSQL", { skip: TEST_DATABASE_URL === undefined ? SKIP_REASON : false }, () => {
  let server: TestServer;

  before(async () => {
    server = await startTestServer(TEST_DATABASE_URL ?? "");
  });

  after(async () => {
    await server?.close();
  });

  /** One tool call per input, then a last step to replay from. */
  async function fidelityAgent(at: AgentTrace, inputs: JsonValue[], onCall: () => void): Promise<string> {
    let traceId = "";
    const echo = at.wrap(
      async (_input: JsonValue) => {
        onCall();
        return { ok: true };
      },
      { name: "echo", kind: "tool" },
    );
    const finish = at.wrap(async (count: number) => ({ count }), { name: "finish", kind: "tool" });
    // The callback returns nothing, so the root's output is the same in both runs.
    await at.trace("fidelity", async (span) => {
      traceId = span.traceId;
      for (const input of inputs) {
        await echo(input);
      }
      await finish(inputs.length);
    });
    return traceId;
  }

  test("a served object keeps its key order, so text built from it before the replay point still matches", async () => {
    // Keys deliberately not in JSONB's order (shorter keys first).
    let traceId = "";
    const run = (at: AgentTrace, onCall: () => void) =>
      at.trace("ordered", async (span) => {
        traceId = span.traceId;
        const lookup = at.wrap(
          async () => {
            onCall();
            return { temperatureC: 14, city: "Oslo", conditions: "light rain" };
          },
          { name: "lookup", kind: "tool" },
        );
        const summarize = at.wrap(async (text: string) => text.length, { name: "summarize", kind: "tool" });
        const finish = at.wrap(async () => "done", { name: "finish", kind: "tool" });
        // As an agent puts a tool result into its next prompt.
        await summarize(JSON.stringify(await lookup()));
        await finish();
      });

    const recorder = createAgentTrace({ apiKey: server.apiKey, baseUrl: server.baseUrl });
    await run(recorder, () => {});
    await recorder.shutdown();
    const sourceTraceId = traceId;
    const cassette = await server.getJson<Cassette>(`/v1/traces/${sourceTraceId}/cassette`);
    const finishSpan = cassette.spans.find((span) => span.name === "finish");
    assert.ok(finishSpan);

    const replayer = createAgentTrace({ apiKey: server.apiKey, baseUrl: server.baseUrl });
    let lookups = 0;
    const result = await replayer.replay({ sourceTraceId, fromSpanId: finishSpan.spanId }, () =>
      run(replayer, () => (lookups += 1)),
    );
    await replayer.shutdown();

    assert.deepEqual(result.divergences, []);
    assert.ok(result.outcome.ok);
    assert.equal(lookups, 0);
    assert.deepEqual(stepsOf(result).map(([, name, mode]) => [name, mode]), [
      ["ordered", "live"],
      ["lookup", "cached"],
      ["summarize", "cached"],
      ["finish", "live"],
    ]);
  });

  test("key order, unicode, NUL, lone surrogates, floats and a truncated value produce no input_mismatch", async () => {
    const names = Object.keys(TRICKY_INPUTS);
    const inputs = Object.values(TRICKY_INPUTS);

    const recorder = createAgentTrace({ apiKey: server.apiKey, baseUrl: server.baseUrl, maxPayloadBytes: MAX_PAYLOAD_BYTES });
    let recordedCalls = 0;
    const sourceTraceId = await fidelityAgent(recorder, inputs, () => (recordedCalls += 1));
    await recorder.shutdown();
    assert.equal(recordedCalls, inputs.length);
    assert.equal(recorder.stats().droppedSpans, 0);

    // The recording comes back as it was sent: keys in their order, text
    // made storable (NUL and lone surrogates become U+FFFD).
    const cassette = await server.getJson<Cassette>(`/v1/traces/${sourceTraceId}/cassette`);
    const echoes = cassette.spans.filter((span) => span.name === "echo");
    assert.equal(echoes.length, inputs.length);
    // A wrapped function records its arguments: the value is the first.
    const recorded = new Map(
      names.map((name, index) => {
        const args = echoes[index]?.input;
        return [name, Array.isArray(args) ? args[0] : args];
      }),
    );
    assert.equal(JSON.stringify(recorded.get("keys")), JSON.stringify(TRICKY_INPUTS.keys));
    assert.deepEqual(recorded.get("nul"), { text: "a�b", "k�ey": "�" });
    assert.deepEqual(recorded.get("surrogates"), { high: "x�y", low: "�", cut: "emoji cut �" });
    // Over the limit, the whole arguments array is replaced by the marker.
    const marker = echoes[names.indexOf("truncated")]?.input as Record<string, JsonValue>;
    assert.equal(typeof marker.sha256, "string");
    assert.ok("agenttrace.truncated" in marker);
    const finish = cassette.spans.find((span) => span.name === "finish");
    assert.ok(finish);

    // The replay passes the same values, every object's keys reversed.
    const replayer = createAgentTrace({ apiKey: server.apiKey, baseUrl: server.baseUrl, maxPayloadBytes: MAX_PAYLOAD_BYTES });
    let replayedCalls = 0;
    const result = await replayer.replay({ sourceTraceId, fromSpanId: finish.spanId }, () =>
      fidelityAgent(replayer, inputs.map(reversedKeys), () => (replayedCalls += 1)),
    );
    await replayer.shutdown();

    assert.deepEqual(result.divergences, []);
    assert.ok(result.outcome.ok);
    assert.equal(result.inputsVerified, true);
    assert.equal(replayedCalls, 0);
    assert.deepEqual(result.calls, { cached: inputs.length, live: 2, blocked: 0 });

    const diff = await server.getJson<TraceDiff>(`/v1/diff?base=${sourceTraceId}&head=${result.traceId}`);
    assert.deepEqual(diff.summary.counts, { same: 2, changed: 0, added: 0, removed: 0, cached: inputs.length, skipped: 0 });
    assert.equal(diff.summary.firstDivergence, null);
  });
});
