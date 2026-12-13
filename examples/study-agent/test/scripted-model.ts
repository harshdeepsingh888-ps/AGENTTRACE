import { MockLanguageModelV4 } from "ai/test";

import type { Flashcard } from "../src/tools";

type GenerateResult = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;
type CallOptions = Parameters<MockLanguageModelV4["doGenerate"]>[0];

export const DEADLOCK_CARDS: Flashcard[] = [
  { question: "Name the four Coffman conditions.", answer: "Mutual exclusion, hold and wait, no preemption, circular wait." },
  { question: "How does ordering resources prevent deadlock?", answer: "Acquiring in increasing order rules out circular wait." },
  { question: "How is deadlock different from starvation?", answer: "A starving process could run but is passed over; a deadlocked one cannot run." },
];

export const QUIZ_TEXT = [
  "1. Name the four Coffman conditions.",
  "2. How does ordering resources prevent deadlock?",
  "3. How is deadlock different from starvation?",
].join("\n");

const USAGE = {
  inputTokens: { total: 120, noCache: 120, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 30, text: 30, reasoning: 0 },
};

function toolCall(id: string, toolName: string, input: unknown): GenerateResult {
  return {
    content: [{ type: "tool-call", toolCallId: id, toolName, input: JSON.stringify(input) }],
    finishReason: { unified: "tool-calls", raw: "tool_calls" },
    usage: USAGE,
    response: { id: `resp-${id}`, modelId: "llama3.1", timestamp: new Date("2026-05-01T09:00:00.000Z") },
    warnings: [],
  };
}

/**
 * A stand-in for the model with a fixed script, chosen by how far the
 * conversation got (the tool results in the prompt), not by how many calls
 * it was asked: a replay serves the first calls without asking it.
 * search_notes, read_note, save_flashcards, then the quiz.
 */
export function scriptedStudyModel(cards: Flashcard[] = DEADLOCK_CARDS): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    provider: "ollama.chat",
    modelId: "llama3.1",
    doGenerate: async (options: CallOptions): Promise<GenerateResult> => {
      const toolResults = options.prompt.filter((message) => message.role === "tool").length;
      switch (toolResults) {
        case 0:
          return toolCall("call-1", "search_notes", { query: "deadlock Coffman" });
        case 1:
          return toolCall("call-2", "read_note", { file: "os-deadlock.md" });
        case 2:
          return toolCall("call-3", "save_flashcards", { topic: "deadlocks", cards });
        default:
          return {
            content: [{ type: "text", text: QUIZ_TEXT }],
            finishReason: { unified: "stop", raw: "stop" },
            usage: USAGE,
            response: { id: "resp-quiz", modelId: "llama3.1", timestamp: new Date("2026-05-01T09:00:01.000Z") },
            warnings: [],
          };
      }
    },
  });
}
