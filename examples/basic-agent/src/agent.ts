import { setTimeout as sleep } from "node:timers/promises";

import { wrapOpenAI, type AgentTrace } from "@agenttrace/sdk";

import type { ChatClient, ChatMessage, ToolDefinition } from "./chat";

export const MODEL = "gpt-4o-mini";

const WEATHER_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Current weather for a city",
    parameters: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
  },
};

export class WeatherTimeoutError extends Error {
  override name = "WeatherTimeoutError";
}

export interface Weather {
  city: string;
  temperatureC: number;
  conditions: string;
}

export type WeatherApi = (city: string) => Promise<Weather>;

/** A weather API that times out on its first call, as real ones sometimes do. */
export function createWeatherApi(): WeatherApi {
  let calls = 0;
  return async function getWeather(city: string): Promise<Weather> {
    calls += 1;
    await sleep(20);
    if (calls === 1) {
      throw new WeatherTimeoutError(`weather API timed out for ${city}`);
    }
    return { city, temperatureC: 14, conditions: "light rain" };
  };
}

/** The same weather API with its timeout fixed: every call answers. */
export function createFixedWeatherApi(): WeatherApi {
  return async function getWeather(city: string): Promise<Weather> {
    await sleep(20);
    return { city, temperatureC: 14, conditions: "light rain" };
  };
}

async function withRetry<T>(run: () => Promise<T>, attempts: number): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= attempts) {
        throw error;
      }
    }
  }
}

export interface AgentResult {
  traceId: string;
  answer: string;
}

export interface RunAgentOptions {
  question?: string;
  /** The API the get_weather tool calls. Default: createWeatherApi(), which times out once. */
  weatherApi?: WeatherApi;
}

/**
 * agent → llm (asks for the weather tool) → tool (times out) → tool
 * (retried, succeeds) → llm (answers). Every step is a span: the agent
 * through at.trace, the LLM calls through wrapOpenAI, the tool through
 * at.wrap. The tool is kind "tool", so a replay serves it from the
 * recording before the replay point and never repeats it by accident.
 */
export async function runAgent(
  at: AgentTrace,
  client: ChatClient,
  { question = "Do I need an umbrella in Oslo today?", weatherApi = createWeatherApi() }: RunAgentOptions = {},
): Promise<AgentResult> {
  const openai = wrapOpenAI(client, { agentTrace: at });
  const getWeather = at.wrap(weatherApi, { name: "get_weather", kind: "tool" });

  return at.trace("weather-agent", { input: { question } }, async (span) => {
    const messages: ChatMessage[] = [
      { role: "system", content: "Answer weather questions. Use get_weather for current conditions." },
      { role: "user", content: question },
    ];

    const first = await openai.chat.completions.create({ model: MODEL, messages, tools: [WEATHER_TOOL] });
    const reply = first.choices[0]?.message;
    const call = reply?.tool_calls?.[0];
    if (reply === undefined || call === undefined) {
      throw new Error("The model answered without asking for the weather");
    }

    const { city } = JSON.parse(call.function.arguments) as { city: string };
    const weather = await withRetry(() => getWeather(city), 2);

    messages.push(reply, { role: "tool", tool_call_id: call.id, content: JSON.stringify(weather) });
    const second = await openai.chat.completions.create({ model: MODEL, messages, tools: [WEATHER_TOOL] });
    const answer = second.choices[0]?.message.content ?? "";

    span.setOutput({ answer });
    return { traceId: span.traceId, answer };
  });
}
