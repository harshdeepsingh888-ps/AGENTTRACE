import path from "node:path";

import { createAgentTrace } from "@agenttrace/sdk";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";

import { runQuiz } from "./agent";

// npm run quiz -w examples/study-agent -- "deadlocks"
//
// The model: any OpenAI-compatible server, Ollama by default.
//   STUDY_AGENT_BASE_URL  default http://localhost:11434/v1
//   STUDY_AGENT_MODEL     default llama3.1
//   STUDY_AGENT_API_KEY   optional (Ollama needs none)
// AGENTTRACE_API_KEY (from .env too) sends the trace to AgentTrace.

try {
  process.loadEnvFile(path.resolve("../../.env"));
} catch {
  // No .env: the environment as it is.
}

const topic = process.argv.slice(2).join(" ").trim() || "deadlocks";
const baseURL = process.env.STUDY_AGENT_BASE_URL || "http://localhost:11434/v1";
const modelId = process.env.STUDY_AGENT_MODEL || "llama3.1";
const provider = createOpenAICompatible({ name: "ollama", baseURL, apiKey: process.env.STUDY_AGENT_API_KEY || undefined });

async function main(): Promise<void> {
  const at = createAgentTrace();
  try {
    const { quiz, traceId } = await runQuiz(at, provider(modelId), topic, {
      notesDir: path.resolve("notes"),
      outDir: path.resolve("out"),
    });
    console.log(quiz);
    console.log(`\nTrace ID: ${traceId}`);
  } catch (error) {
    console.error(`The quiz failed: ${error instanceof Error ? error.message : String(error)}`);
    console.error(`Is the model server running at ${baseURL}, with ${modelId} pulled? See examples/study-agent/README.md.`);
    process.exitCode = 1;
  } finally {
    await at.shutdown();
  }
}

void main();
