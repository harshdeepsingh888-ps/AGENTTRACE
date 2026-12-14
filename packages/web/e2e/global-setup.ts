import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { E2E_BASE_URL, E2E_PORT, e2eEnabled, REPO_ROOT } from "./environment";

const SERVER_DIR = path.join(REPO_ROOT, "packages", "server");
const WEB_DIR = path.join(REPO_ROOT, "packages", "web");
const EXAMPLE_DIR = path.join(REPO_ROOT, "examples", "basic-agent");

/** How many times the example agent runs, so the list has more than one row. */
const EXAMPLE_RUNS = 3;

/**
 * Runs a TypeScript file in-process with tsx (`node --import tsx`), so the
 * process we start is the one we stop: no wrapper with a child left behind.
 */
function runTs(cwd: string, file: string, args: string[], env: NodeJS.ProcessEnv): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ["--import", "tsx", file, ...args], { cwd, env, encoding: "utf8" });
}

function check(step: string, result: SpawnSyncReturns<string>): string {
  if (result.status !== 0) {
    // stderr only: stdout of keys:create holds the key.
    throw new Error(`${step} failed (exit ${result.status}):\n${result.stderr || result.error?.message || ""}`);
  }
  return result.stdout;
}

async function waitForHealth(timeoutMs: number, output: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${E2E_BASE_URL}/health`);
      if (response.ok) {
        return;
      }
    } catch {
      // Not listening yet.
    }
    await sleep(200);
  }
  throw new Error(`The server did not start on port ${E2E_PORT}:\n${output()}`);
}

function createKey(env: NodeJS.ProcessEnv, project: string): string {
  const created = check("Creating an API key", runTs(SERVER_DIR, "src/scripts/create-key.ts", ["--project", project], env));
  // The key is alone on its line; an earlier line shows only its prefix.
  const apiKey = /^\s*(at_[A-Za-z0-9_-]{20,})\s*$/m.exec(created)?.[1];
  if (apiKey === undefined) {
    throw new Error("keys:create printed no key.");
  }
  return apiKey;
}

/** Runs the example agent once with this key: its trace ID. */
function runExample(env: NodeJS.ProcessEnv, serverOutput: () => string): string {
  const example = runTs(EXAMPLE_DIR, "src/main.ts", [], env);
  const result = check("Running the example agent", example);
  const match = /Trace ID: ([0-9a-f]{32}) \(5 spans sent, 0 dropped\)/.exec(result);
  if (match?.[1] === undefined) {
    throw new Error(
      `The example agent did not report 5 spans sent:\n${result}\n${example.stderr}\nServer:\n${serverOutput()}`,
    );
  }
  return match[1];
}

/**
 * Builds the UI, migrates the test database, creates a project and key,
 * starts the server on it, and runs the example agent against it. Then,
 * in a project of its own (so the smoke test's list is unchanged), records
 * the example once more and replays it with npm run replay's script. The
 * keys and trace IDs reach the tests through process.env. Returns the
 * teardown that stops the server.
 */
export default async function globalSetup(): Promise<(() => Promise<void>) | undefined> {
  if (!e2eEnabled()) {
    console.log("Skipping the e2e smoke test: set E2E=1 and TEST_DATABASE_URL to run it.");
    return undefined;
  }

  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL };

  check(
    "Building the UI",
    spawnSync(process.execPath, [path.join(REPO_ROOT, "node_modules", "vite", "bin", "vite.js"), "build"], {
      cwd: WEB_DIR,
      env,
      encoding: "utf8",
    }),
  );
  check("Migrating the test database", runTs(SERVER_DIR, "src/config/migrate.ts", [], env));

  const apiKey = createKey(env, `e2e-${Date.now()}`);
  const replayApiKey = createKey(env, `e2e-replay-${Date.now()}`);

  let output = "";
  const server = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: SERVER_DIR,
    env: { ...env, PORT: String(E2E_PORT), AGENTTRACE_UI_DIR: path.join(WEB_DIR, "dist") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  server.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const stop = async () => {
    if (server.exitCode === null) {
      server.kill();
    }
  };

  try {
    await waitForHealth(30_000, () => output);

    const exampleEnv = { ...env, AGENTTRACE_API_KEY: apiKey, AGENTTRACE_BASE_URL: E2E_BASE_URL };
    let traceId = "";
    for (let run = 0; run < EXAMPLE_RUNS; run += 1) {
      traceId = runExample(exampleEnv, () => output);
    }

    const replayEnv = { ...env, AGENTTRACE_API_KEY: replayApiKey, AGENTTRACE_BASE_URL: E2E_BASE_URL };
    const sourceTraceId = runExample(replayEnv, () => output);
    const replay = check("Replaying the example agent", runTs(EXAMPLE_DIR, "src/replay.ts", [sourceTraceId], replayEnv));
    const replayTraceId = /Replay trace ID: ([0-9a-f]{32}) \(4 spans sent, 0 dropped\)/.exec(replay)?.[1];
    // A served step shows the time serving took, e.g. "(4 ms, $0)".
    if (replayTraceId === undefined || !/served from recording \(\d+ ms, \$0\)/.test(replay)) {
      throw new Error(`The replay script did not report a replay of 4 spans, one served:\n${replay}\nServer:\n${output}`);
    }

    process.env.E2E_API_KEY = apiKey;
    process.env.E2E_TRACE_ID = traceId;
    process.env.E2E_REPLAY_API_KEY = replayApiKey;
    process.env.E2E_REPLAY_SOURCE_ID = sourceTraceId;
    process.env.E2E_REPLAY_TRACE_ID = replayTraceId;
  } catch (error) {
    await stop();
    throw error;
  }

  return stop;
}
