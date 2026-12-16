import { existsSync } from "node:fs";
import path from "node:path";

import { createReincarn8 } from "@reincarn8/sdk";

import { runAgent } from "./agent";
import { createFakeOpenAI } from "./fake-openai";
import { fetchCommand } from "./fetch-command";

const DEFAULT_BASE_URL = "http://localhost:4000";

// The repository's root .env, where the README has you put
// REINCARN8_API_KEY. Variables already set in the shell win.
const rootEnv = path.resolve(__dirname, "..", "..", "..", ".env");
if (existsSync(rootEnv) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(rootEnv);
}

async function main(): Promise<void> {
  // Reads REINCARN8_API_KEY and REINCARN8_BASE_URL.
  const r8 = createReincarn8();

  const { traceId, answer } = await runAgent(r8, createFakeOpenAI());

  // A short script must wait for its spans to be sent before it exits.
  await r8.shutdown();

  console.log(`Answer: ${answer}`);
  if (/^0+$/.test(traceId)) {
    console.log(
      "\nNothing was recorded: REINCARN8_API_KEY is not set. Create a key with\n" +
        '  npm run keys:create -- --project "basic-agent"\n' +
        "and put it in .env as REINCARN8_API_KEY=<key>.",
    );
    return;
  }

  const { exportedSpans, droppedSpans } = r8.stats();
  const baseUrl = (process.env.REINCARN8_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
  console.log(`Trace ID: ${traceId} (${exportedSpans} spans sent, ${droppedSpans} dropped)`);
  console.log("\nFetch it with:");
  console.log(`  ${fetchCommand(`${baseUrl}/v1/traces/${traceId}`)}`);
}

void main();
