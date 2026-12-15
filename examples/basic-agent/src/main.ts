import { existsSync } from "node:fs";
import path from "node:path";

import { createAgentTrace } from "@agenttrace/sdk";

import { runAgent } from "./agent";
import { createFakeOpenAI } from "./fake-openai";
import { fetchCommand } from "./fetch-command";

const DEFAULT_BASE_URL = "http://localhost:4000";

// The repository's root .env, where the README has you put
// AGENTTRACE_API_KEY. Variables already set in the shell win.
const rootEnv = path.resolve(__dirname, "..", "..", "..", ".env");
if (existsSync(rootEnv) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(rootEnv);
}

async function main(): Promise<void> {
  // Reads AGENTTRACE_API_KEY and AGENTTRACE_BASE_URL.
  const at = createAgentTrace();

  const { traceId, answer } = await runAgent(at, createFakeOpenAI());

  // A short script must wait for its spans to be sent before it exits.
  await at.shutdown();

  console.log(`Answer: ${answer}`);
  if (/^0+$/.test(traceId)) {
    console.log(
      "\nNothing was recorded: AGENTTRACE_API_KEY is not set. Create a key with\n" +
        '  npm run keys:create -- --project "basic-agent"\n' +
        "and put it in .env as AGENTTRACE_API_KEY=<key>.",
    );
    return;
  }

  const { exportedSpans, droppedSpans } = at.stats();
  const baseUrl = (process.env.AGENTTRACE_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
  console.log(`Trace ID: ${traceId} (${exportedSpans} spans sent, ${droppedSpans} dropped)`);
  console.log("\nFetch it with:");
  console.log(`  ${fetchCommand(`${baseUrl}/v1/traces/${traceId}`)}`);
}

void main();
