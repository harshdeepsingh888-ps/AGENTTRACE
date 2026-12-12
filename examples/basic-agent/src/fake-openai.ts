import { setTimeout as sleep } from "node:timers/promises";

import type { ChatClient, ChatCompletion, ChatMessage, ChatRequest } from "./chat";

/** The dated model name a provider reports for the "gpt-4o-mini" alias. */
export const FAKE_MODEL_VERSION = "gpt-4o-mini-2024-07-18";

/** Token counts the fake reports: first the tool call, then the answer. */
export const FAKE_USAGE = [
  { prompt_tokens: 62, completion_tokens: 18 },
  { prompt_tokens: 104, completion_tokens: 21 },
] as const;

function completion(
  sequence: number,
  message: Extract<ChatMessage, { role: "assistant" }>,
  finishReason: "stop" | "tool_calls",
  usage: { prompt_tokens: number; completion_tokens: number },
): ChatCompletion {
  return {
    id: `chatcmpl-fake-${sequence}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: FAKE_MODEL_VERSION,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens },
  };
}

/**
 * An OpenAI-compatible client that answers without a network or an API
 * key: it asks for the weather tool first, then answers from its result.
 */
export function createFakeOpenAI(): ChatClient {
  let calls = 0;

  async function create(request: ChatRequest): Promise<ChatCompletion> {
    calls += 1;
    await sleep(30);

    const toolResult = [...request.messages].reverse().find((message) => message.role === "tool");
    if (toolResult === undefined) {
      const question = request.messages.find((message) => message.role === "user")?.content ?? "";
      const city = /\bin ([A-Z][a-zA-Z]+)/.exec(question ?? "")?.[1] ?? "Oslo";
      return completion(
        calls,
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: `call_${calls}`,
              type: "function",
              function: { name: "get_weather", arguments: JSON.stringify({ city }) },
            },
          ],
        },
        "tool_calls",
        FAKE_USAGE[0],
      );
    }

    const weather = JSON.parse(toolResult.content) as {
      city: string;
      temperatureC: number;
      conditions: string;
    };
    const umbrella = weather.conditions.includes("rain") ? "yes, take an umbrella" : "no umbrella needed";
    return completion(
      calls,
      {
        role: "assistant",
        content: `It's ${weather.temperatureC}°C with ${weather.conditions} in ${weather.city}, so ${umbrella}.`,
      },
      "stop",
      FAKE_USAGE[1],
    );
  }

  return { chat: { completions: { create } } };
}
