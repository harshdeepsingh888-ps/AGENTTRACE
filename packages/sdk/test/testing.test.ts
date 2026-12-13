import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, describe, test } from "node:test";

import { ReplaySetupError } from "../src/index";
import { CassetteTestError, cassetteTest, lineDiff, loadCassette, saveCassette } from "../src/testing";
import { createAgentTraceWith } from "../src/tracer";
import type { AgentTrace } from "../src/types";

/** cassetteTest and its cassette files, in a temporary directory. */

const dir = mkdtempSync(path.join(tmpdir(), "agenttrace-testing-"));
after(() => rmSync(dir, { recursive: true, force: true }));

let counter = 0;
function cassettePath(name = "weather"): string {
  counter += 1;
  return path.join(dir, `case-${counter}`, `${name}.cassette.json`);
}

/** No API key: nothing is sent anywhere. */
function keyless(): AgentTrace {
  return createAgentTraceWith({ logger: () => {} }, { env: {}, onBeforeExit: () => () => {} });
}

interface Change {
  prompt?: string;
  skipTool?: boolean;
  suffix?: string;
}

/** The agent: plans, looks up the weather, answers. `ran` counts real calls. */
function weatherAgent(at: AgentTrace, change: Change = {}) {
  const ran = { chat: 0, weather: 0 };
  const chat = at.wrap(
    async (prompt: string) => {
      ran.chat += 1;
      return prompt.startsWith("answer: ") ? `It is ${prompt.slice("answer: ".length)}` : "call get_weather";
    },
    { name: "chat", kind: "llm" },
  );
  const getWeather = at.wrap(
    async (_city: string) => {
      ran.weather += 1;
      return "sunny";
    },
    { name: "get_weather", kind: "tool" },
  );
  const run = () =>
    at.trace("agent", async () => {
      await chat(change.prompt ?? "plan: the weather in Paris?");
      const weather = change.skipTool === true ? "sunny" : await getWeather("Paris");
      const answer = await chat(`answer: ${weather}`);
      return `${answer}${change.suffix ?? ""}`;
    });
  return { run, ran };
}

async function recordOnce(file: string): Promise<void> {
  const at = keyless();
  const result = await cassetteTest({ agentTrace: at, cassette: file, run: weatherAgent(at).run, record: "all" });
  assert.equal(result.recorded, true);
}

async function failure(promise: Promise<unknown>): Promise<CassetteTestError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof CassetteTestError, `expected a CassetteTestError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected the cassette test to fail");
}

const savedEnv = { record: process.env.AGENTTRACE_RECORD, reports: process.env.AGENTTRACE_REPORT_DIR };
beforeEach(() => {
  delete process.env.AGENTTRACE_RECORD;
  delete process.env.AGENTTRACE_REPORT_DIR;
});
after(() => {
  for (const [key, value] of [
    ["AGENTTRACE_RECORD", savedEnv.record],
    ["AGENTTRACE_REPORT_DIR", savedEnv.reports],
  ] as const) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

describe("cassetteTest", () => {
  test("records a run, then replays it offline and passes", async () => {
    const file = cassettePath();
    const at = keyless();
    const recording = weatherAgent(at);
    const recorded = await cassetteTest({ agentTrace: at, cassette: file, run: recording.run, record: "missing" });
    assert.deepEqual([recorded.recorded, recorded.value], [true, "It is sunny"]);
    assert.deepEqual(recording.ran, { chat: 2, weather: 1 });

    // Pretty JSON, LF only, a final newline.
    const text = readFileSync(file, "utf8");
    assert.ok(text.endsWith("}\n"));
    assert.equal(text.includes("\r"), false);
    assert.equal(loadCassette(file).spans.length, 4);

    const replaying = weatherAgent(at);
    const replayed = await cassetteTest({ agentTrace: at, cassette: file, run: replaying.run });
    assert.equal(replayed.recorded, false);
    assert.equal(replayed.value, "It is sunny");
    assert.deepEqual(replaying.ran, { chat: 0, weather: 0 });
    assert.deepEqual(replayed.replay?.calls, { cached: 3, live: 1, blocked: 0 });
  });

  test("a changed prompt fails with input_mismatch, naming the span", async () => {
    const file = cassettePath();
    await recordOnce(file);
    const at = keyless();
    const agent = weatherAgent(at, { prompt: "plan: the weather in Rome?" });
    const error = await failure(cassetteTest({ agentTrace: at, cassette: file, run: agent.run }));
    assert.match(error.message, /input_mismatch \(before\): llm "chat" has another input than the recorded llm "chat"/);
    assert.match(error.message, /AGENTTRACE_RECORD=all/);
    // The changed call was not made: the test stays offline.
    assert.equal(agent.ran.chat, 0);
  });

  test("a removed tool call fails with missing_call", async () => {
    const file = cassettePath();
    await recordOnce(file);
    const at = keyless();
    const error = await failure(cassetteTest({ agentTrace: at, cassette: file, run: weatherAgent(at, { skipTool: true }).run }));
    assert.deepEqual(error.failures.length, 1);
    assert.match(error.failures[0] ?? "", /^missing_call \(before\): The recorded tool "get_weather" \([0-9a-f]{16}\) was not called/);
  });

  test("a changed output fails with a line diff, unless compareOutput is false", async () => {
    const file = cassettePath();
    await recordOnce(file);
    const at = keyless();
    const error = await failure(cassetteTest({ agentTrace: at, cassette: file, run: weatherAgent(at, { suffix: "!" }).run }));
    assert.match(error.message, /output: the run returned another value than it recorded\n\s+- "It is sunny"\n\s+\+ "It is sunny!"/);

    const relaxed = await cassetteTest({
      agentTrace: at,
      cassette: file,
      run: weatherAgent(at, { suffix: "!" }).run,
      compareOutput: false,
    });
    assert.equal(relaxed.value, "It is sunny!");
  });

  test("record modes: none needs the file, missing records only once, all always records", async () => {
    const file = cassettePath();
    const at = keyless();
    const none = await failure(cassetteTest({ agentTrace: at, cassette: file, run: weatherAgent(at).run, record: "none" }));
    assert.match(none.message, /no cassette at .*AGENTTRACE_RECORD=missing/);

    const first = await cassetteTest({ agentTrace: at, cassette: file, run: weatherAgent(at).run, record: "missing" });
    const traceId = loadCassette(file).trace.traceId;
    const second = await cassetteTest({ agentTrace: at, cassette: file, run: weatherAgent(at).run, record: "missing" });
    assert.deepEqual([first.recorded, second.recorded], [true, false]);
    assert.equal(loadCassette(file).trace.traceId, traceId);

    const third = await cassetteTest({ agentTrace: at, cassette: file, run: weatherAgent(at).run, record: "all" });
    assert.equal(third.recorded, true);
    assert.notEqual(loadCassette(file).trace.traceId, traceId);
  });

  test("AGENTTRACE_RECORD is the default record mode", async () => {
    const file = cassettePath();
    await recordOnce(file);
    const traceId = loadCassette(file).trace.traceId;
    const at = keyless();
    process.env.AGENTTRACE_RECORD = "all";
    const result = await cassetteTest({ agentTrace: at, cassette: file, run: weatherAgent(at).run });
    assert.equal(result.recorded, true);
    assert.notEqual(loadCassette(file).trace.traceId, traceId);

    process.env.AGENTTRACE_RECORD = "sometimes";
    await failure(cassetteTest({ agentTrace: at, cassette: file, run: weatherAgent(at).run }));
  });

  test("with AGENTTRACE_REPORT_DIR set, writes a report per test", async () => {
    const file = cassettePath();
    await recordOnce(file);
    const reports = path.join(dir, "reports");
    process.env.AGENTTRACE_REPORT_DIR = reports;
    const at = keyless();
    await cassetteTest({ agentTrace: at, cassette: file, run: weatherAgent(at).run, name: "Weather: passes" });
    await failure(
      cassetteTest({ agentTrace: at, cassette: file, run: weatherAgent(at, { skipTool: true }).run, name: "Weather: fails" }),
    );

    const passed = JSON.parse(readFileSync(path.join(reports, "weather-passes.json"), "utf8"));
    assert.equal(passed.status, "passed");
    assert.equal(passed.cassette, file);
    assert.deepEqual(passed.calls, { cached: 3, live: 1, blocked: 0 });
    assert.equal(passed.failure, null);
    assert.equal(typeof passed.durationMs, "number");
    const failed = JSON.parse(readFileSync(path.join(reports, "weather-fails.json"), "utf8"));
    assert.equal(failed.status, "failed");
    assert.deepEqual(
      failed.divergences.map((divergence: { kind: string; region: string; name: string }) => [divergence.kind, divergence.region, divergence.name]),
      [["missing_call", "before", "get_weather"]],
    );
    assert.match(failed.failure, /^missing_call/);
  });

  test("a Windows-style path works", async () => {
    const separator = process.platform === "win32" ? "\\" : "/";
    const file = [dir, "win style", "nested", "weather.cassette.json"].join(separator);
    const at = keyless();
    await cassetteTest({ agentTrace: at, cassette: file, run: weatherAgent(at).run, record: "missing" });
    assert.ok(existsSync(file));
    const replayed = await cassetteTest({ agentTrace: at, cassette: file, run: weatherAgent(at).run });
    assert.equal(replayed.recorded, false);
  });

  test("loadCassette rejects a file that is not a cassette, and saveCassette round-trips", () => {
    const file = cassettePath("broken");
    saveCassette(file, {
      format: "agenttrace.cassette",
      version: 1,
      exportedAt: "2026-01-01T00:00:00.000Z",
      trace: {
        traceId: "a".repeat(32),
        name: "agent",
        status: "ok",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-01T00:00:00.000Z",
        durationMs: 0,
        spanCount: 1,
      },
      spans: [
        {
          spanId: "b".repeat(16),
          parentSpanId: null,
          name: "agent",
          kind: "agent",
          sequence: 0,
          startTime: "2026-01-01T00:00:00.000Z",
          endTime: "2026-01-01T00:00:00.000Z",
          status: "ok",
          attributes: {},
          model: null,
          provider: null,
          usage: { inputTokens: null, outputTokens: null, costUsd: null },
        },
      ],
    });
    assert.equal(loadCassette(file).trace.name, "agent");
    writeFileSync(file, "{ not json", "utf8");
    assert.throws(() => loadCassette(file), (error: unknown) => error instanceof ReplaySetupError && error.code === "invalid_cassette");
  });

  test("lineDiff shows only what changed, with a line of context", () => {
    assert.deepEqual(lineDiff(["{", '  "a": 1,', '  "b": 2,', '  "c": 3,', '  "d": 4', "}"], ["{", '  "a": 1,', '  "b": 5,', '  "c": 3,', '  "d": 4', "}"]), [
      '    "a": 1,',
      '-   "b": 2,',
      '+   "b": 5,',
      '    "c": 3,',
      "  ...",
    ]);
  });
});
