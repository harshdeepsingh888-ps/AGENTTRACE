import { agentTraceMiddleware, traceTools, type AgentTrace } from "@agenttrace/sdk";
import { generateText, stepCountIs, wrapLanguageModel } from "ai";

import { createStudyTools, type StudyFolders } from "./tools";

/** A language model the AI SDK can call (LanguageModelV4). */
export type StudyModel = Parameters<typeof wrapLanguageModel>[0]["model"];

export const SYSTEM_PROMPT = [
  "You are a study coach. The student's notes are your only source.",
  "1. Call search_notes to find the notes about the topic.",
  "2. Call read_note to read the most relevant note in full.",
  "3. Write 3 short quiz questions with answers, from that note only.",
  "4. Call save_flashcards once with them.",
  "5. Reply with the questions only, numbered, so the student can try them.",
].join("\n");

export interface QuizResult {
  traceId: string;
  quiz: string;
}

/**
 * "Quiz me on <topic> from my notes": one AI SDK agent run. The model
 * calls are traced by agentTraceMiddleware, the tools by traceTools, all
 * under one "study-agent" trace.
 */
export function runQuiz(at: AgentTrace, model: StudyModel, topic: string, folders: StudyFolders): Promise<QuizResult> {
  return at.trace("study-agent", { input: { topic } }, async (span) => {
    const result = await generateText({
      model: wrapLanguageModel({ model, middleware: agentTraceMiddleware({ agentTrace: at }) }),
      system: SYSTEM_PROMPT,
      prompt: `Quiz me on ${topic} from my notes.`,
      tools: traceTools(createStudyTools(folders), { agentTrace: at }),
      stopWhen: stepCountIs(6),
    });
    // The trace's output: the quiz, not the trace id, which every run changes.
    span.setOutput({ quiz: result.text });
    return { traceId: span.traceId, quiz: result.text };
  });
}
