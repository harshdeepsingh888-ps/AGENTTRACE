import { existsSync } from "node:fs";
import path from "node:path";

import { createAgentTrace, ReplaySetupError, type ReplayResult, type ReplayStep } from "@agenttrace/sdk";

import { createFixedWeatherApi, runAgent, type AgentResult } from "./agent";
import { createFakeOpenAI } from "./fake-openai";

/**
 * Replays a recorded run of the example agent with its weather API fixed:
 *
 *   npm run replay -w examples/basic-agent -- <traceId> [spanId]
 *
 * Every LLM call and tool call before the span is served from the
 * recording (no network, $0); that span and everything after it run live.
 * Without a span ID it replays from the get_weather call that failed.
 */

const DEFAULT_BASE_URL = "http://localhost:4000";
const TRACE_ID = /^[0-9a-f]{32}$/;
const SPAN_ID = /^[0-9a-f]{16}$/;

// The repository's root .env, as for npm run example. Variables already
// set in the shell win.
const rootEnv = path.resolve(__dirname, "..", "..", "..", ".env");
if (existsSync(rootEnv) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(rootEnv);
}

interface OutlineNode {
  spanId: string;
  name: string;
  kind: string;
  status: string;
  children: OutlineNode[];
}

/** The first get_weather call that failed, in the order the spans started. */
function findFailedWeatherCall(nodes: OutlineNode[]): OutlineNode | undefined {
  for (const node of nodes) {
    if (node.kind === "tool" && node.name === "get_weather" && node.status === "error") {
      return node;
    }
    const below = findFailedWeatherCall(node.children);
    if (below !== undefined) {
      return below;
    }
  }
  return undefined;
}

async function defaultSpanId(baseUrl: string, apiKey: string, traceId: string): Promise<string> {
  const response = await fetch(`${baseUrl}/v1/traces/${traceId}?payloads=false`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (response.status === 404) {
    throw new Error(`Trace ${traceId} was not found in this key's project.`);
  }
  if (!response.ok) {
    throw new Error(`GET /v1/traces/${traceId} answered ${response.status}: ${await response.text()}`);
  }
  const outline = (await response.json()) as { spans: OutlineNode[] };
  const failed = findFailedWeatherCall(outline.spans);
  if (failed === undefined) {
    throw new Error(`Trace ${traceId} has no failed get_weather call. Pass the span to replay from: <traceId> <spanId>.`);
  }
  return failed.spanId;
}

/** "served from recording (1 ms, $0)", "ran live (21 ms)" or "blocked". */
function describeStep(step: ReplayStep): string {
  switch (step.mode) {
    case "cached":
      // The time it took to serve the call from the recording: no model was called.
      return step.durationMs === null
        ? "served from recording ($0)"
        : `served from recording (${Math.round(step.durationMs)} ms, $0)`;
    case "live":
      return step.durationMs === null ? "ran live" : `ran live (${Math.round(step.durationMs)} ms)`;
    case "blocked":
      return "blocked: a tool not allowed to run live (liveTools)";
  }
}

function printSteps(steps: ReplayStep[]): void {
  const depth = new Map<string, number>();
  const rows = steps.map((step) => {
    const level = step.parentSpanId === null ? 0 : (depth.get(step.parentSpanId) ?? 0) + 1;
    depth.set(step.spanId, level);
    return { label: `${"  ".repeat(level)}${step.kind} ${step.name}`, step };
  });
  const width = Math.max(...rows.map((row) => row.label.length));
  for (const { label, step } of rows) {
    console.log(`  ${label.padEnd(width)}  ${describeStep(step)}`);
  }
}

function printOutcome(result: ReplayResult<AgentResult>): void {
  if (result.outcome.ok) {
    console.log(`\nAnswer: ${result.outcome.value.answer}`);
  } else {
    const error = result.outcome.error;
    console.log(`\nThe agent threw: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
  }

  // Before the replay point, or at it: the recording no longer stands in
  // for the run. After it: the live part went another way, as expected.
  const divergences = result.divergences.filter((divergence) => divergence.region !== "after");
  const changedAfter = result.divergences.filter((divergence) => divergence.region === "after");
  if (divergences.length === 0) {
    console.log("\nNo divergences: up to the replay point, every call matched the recording.");
  } else {
    console.log(`\nDivergences (${divergences.length}):`);
    for (const divergence of divergences) {
      console.log(`  ${divergence.kind} (${divergence.region}): ${divergence.message}`);
    }
  }
  if (changedAfter.length > 0) {
    console.log(`\nChanged after the replay point (${changedAfter.length}):`);
    for (const divergence of changedAfter) {
      console.log(`  ${divergence.kind}: ${divergence.message}`);
    }
  }
  if (!result.inputsVerified) {
    console.log("\nSome inputs were matched by name only (content capture off, or too large to hash).");
  }
}

async function main(): Promise<number> {
  const [traceId = "", spanArg] = process.argv.slice(2);
  if (!TRACE_ID.test(traceId) || (spanArg !== undefined && !SPAN_ID.test(spanArg))) {
    console.error("Usage: npm run replay -w examples/basic-agent -- <traceId> [spanId]");
    console.error("  traceId: 32 lowercase hex characters, as npm run example prints it");
    console.error("  spanId:  16 lowercase hex characters; default: the get_weather call that failed");
    return 1;
  }
  const apiKey = process.env.AGENTTRACE_API_KEY?.trim() ?? "";
  if (apiKey === "") {
    console.error("AGENTTRACE_API_KEY is not set: put the key you recorded with in .env.");
    return 1;
  }
  const baseUrl = (process.env.AGENTTRACE_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");

  // Reads AGENTTRACE_API_KEY and AGENTTRACE_BASE_URL.
  const at = createAgentTrace();
  try {
    const fromSpanId = spanArg ?? (await defaultSpanId(baseUrl, apiKey, traceId));
    console.log(`Replaying trace ${traceId} from span ${fromSpanId}, with the weather API fixed.\n`);

    const result = await at.replay({ sourceTraceId: traceId, fromSpanId }, () =>
      runAgent(at, createFakeOpenAI(), { weatherApi: createFixedWeatherApi() }),
    );
    // Send the replay's spans before saying where to see them.
    await at.flush();

    printSteps(result.steps);
    printOutcome(result);

    const { exportedSpans, droppedSpans } = at.stats();
    console.log(`\nReplay trace ID: ${result.traceId} (${exportedSpans} spans sent, ${droppedSpans} dropped)`);
    console.log("Compare it with the recording in the web UI:");
    console.log(`  ${baseUrl}/diff?base=${traceId}&head=${result.traceId}`);
    return 0;
  } catch (error) {
    if (error instanceof ReplaySetupError) {
      console.error(`Cannot replay (${error.code}): ${error.message}`);
    } else {
      console.error(error instanceof Error ? error.message : error);
    }
    return 1;
  } finally {
    await at.shutdown();
  }
}

void main().then((code) => {
  process.exitCode = code;
});
