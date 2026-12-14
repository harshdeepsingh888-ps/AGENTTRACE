import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type {
  LanguageModelV4GenerateResult,
  LanguageModelV4Middleware,
  LanguageModelV4StreamPart,
  LanguageModelV4Usage,
} from "@ai-sdk/provider";
import { generateText, jsonSchema, stepCountIs, streamText, tool, wrapLanguageModel, type ToolSet } from "ai";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";

import { REPLAY_MODE_ATTRIBUTE } from "../src/attributes";
import { agentTraceMiddleware, traceTools } from "../src/index";
import type { Cassette, CassetteSpan } from "../src/replay/types";
import type { AgentTrace, ExportedSpan } from "../src/types";
import { toCassette } from "./helpers/cassette";
import { createTestTrace, only } from "./helpers/test-trace";

/**
 * The Vercel AI SDK integration, against the real `ai` package and its
 * mock model: what model calls and tool executions record, and how they
 * replay.
 */

// The middleware is a LanguageModelV4Middleware: the typecheck checks it.
const middleware: LanguageModelV4Middleware = agentTraceMiddleware();
void middleware;

const TIMESTAMP = new Date("2026-03-04T05:06:07.000Z");

function usage(input: number, output: number): LanguageModelV4Usage {
  return {
    inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: output, text: output, reasoning: 0 },
  };
}

function askWeather(id: string, ...cities: string[]): LanguageModelV4GenerateResult {
  return {
    content: cities.map((city, index) => ({
      type: "tool-call" as const,
      toolCallId: `${id}-${index}`,
      toolName: "weather",
      // Not JSON.stringify's spacing: the text is kept as the model sent it.
      input: `{"city": "${city}"}`,
    })),
    finishReason: { unified: "tool-calls", raw: "tool_calls" },
    usage: usage(10, 5),
    response: { id: `resp-${id}`, modelId: "mock-model-1", timestamp: TIMESTAMP },
    warnings: [],
  };
}

function answer(text: string): LanguageModelV4GenerateResult {
  return {
    content: [{ type: "text", text }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: usage(20, 7),
    response: { id: "resp-answer", modelId: "mock-model-1", timestamp: TIMESTAMP },
    warnings: [],
  };
}

function mockModel(options: ConstructorParameters<typeof MockLanguageModelV4>[0]): MockLanguageModelV4 {
  return new MockLanguageModelV4({ provider: "mock.chat", modelId: "mock-model-1", ...options });
}

/** The weather tool; `ran` lists the cities it really ran for. */
function weatherTool(ran: string[]) {
  return tool({
    description: "The current weather in a city",
    inputSchema: jsonSchema<{ city: string }>({
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    }),
    execute: async ({ city }: { city: string }) => {
      ran.push(city);
      return `${city}: 12C`;
    },
  });
}

function tracedTools(ran: string[], at: AgentTrace) {
  return traceTools(
    {
      weather: weatherTool(ran),
      // No execute: left as it is.
      handOff: tool({ description: "Hand the question to a person", inputSchema: jsonSchema({ type: "object" }) }),
    },
    { agentTrace: at },
  );
}

function traced(model: MockLanguageModelV4, at: AgentTrace) {
  return wrapLanguageModel({ model, middleware: agentTraceMiddleware({ agentTrace: at }) });
}

/** The agent: asks about Oslo, with up to three model calls. */
function weatherAgent(at: AgentTrace, model: MockLanguageModelV4, tools: ToolSet) {
  return at.trace("agent", async () => {
    const result = await generateText({
      model: traced(model, at),
      tools,
      prompt: "What is the weather in Oslo?",
      stopWhen: stepCountIs(3),
    });
    return at.span("finish", () => result.text);
  });
}

function ofKind(spans: readonly ExportedSpan[], kind: string): ExportedSpan[] {
  return spans.filter((span) => span.kind === kind).sort((a, b) => a.sequence - b.sequence);
}

async function record(model: MockLanguageModelV4, ran: string[] = []): Promise<{ cassette: Cassette; spans: ExportedSpan[] }> {
  const recorder = createTestTrace();
  await weatherAgent(recorder.at, model, tracedTools(ran, recorder.at));
  const spans = await recorder.sent();
  return { cassette: toCassette(spans), spans };
}

function spanNamed(cassette: Cassette, name: string, index = 0): CassetteSpan {
  const span = cassette.spans.filter((candidate) => candidate.name === name)[index];
  assert.ok(span, `no recorded span ${name}`);
  return span;
}

describe("agentTraceMiddleware and traceTools", () => {
  test("generateText records one llm span per model call and a tool span per execution, in the trace", async () => {
    const ran: string[] = [];
    const { spans } = await record(mockModel({ doGenerate: [askWeather("call-1", "Oslo"), answer("12C in Oslo.")] }), ran);

    const agent = only(spans, "agent");
    const [first, second] = ofKind(spans, "llm");
    const weather = only(spans, "weather");
    assert.ok(first && second);
    assert.deepEqual(ran, ["Oslo"]);
    for (const span of [first, weather, second]) {
      assert.equal(span.parentSpanId, agent.spanId);
      assert.equal(span.traceId, agent.traceId);
    }
    assert.ok(first.sequence < weather.sequence && weather.sequence < second.sequence);

    assert.equal(first.name, "chat mock-model-1");
    assert.equal(first.model, "mock-model-1");
    assert.equal(first.provider, "mock");
    assert.equal(first.inputTokens, 10);
    assert.equal(first.outputTokens, 5);
    assert.equal(second.inputTokens, 20);
    assert.deepEqual(first.output, [
      { type: "tool-call", toolCallId: "call-1-0", toolName: "weather", input: '{"city": "Oslo"}' },
    ]);
    assert.deepEqual(second.output, [{ type: "text", text: "12C in Oslo." }]);
    assert.deepEqual(first.attributes?.["agenttrace.ai_sdk.finish_reason"], { unified: "tool-calls", raw: "tool_calls" });
    assert.deepEqual(first.attributes?.["agenttrace.ai_sdk.response"], {
      id: "resp-call-1",
      modelId: "mock-model-1",
      timestamp: TIMESTAMP.toISOString(),
    });
    assert.deepEqual(first.attributes?.["gen_ai.response.finish_reasons"], ["tool-calls"]);

    // The input: the prompt and the tools as the model is told them.
    const input = first.input as Record<string, unknown>;
    assert.ok(Array.isArray(input.prompt));
    assert.deepEqual(input.tools, [
      {
        name: "weather",
        description: "The current weather in a city",
        inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      },
      { name: "handOff", description: "Hand the question to a person", inputSchema: { type: "object" } },
    ]);
    assert.equal("headers" in input, false);

    assert.deepEqual(weather.input, { city: "Oslo" });
    assert.equal(weather.output, "Oslo: 12C");
  });

  test("bytes in a prompt are recorded as their size and hash, and headers never", async () => {
    const recorder = createTestTrace();
    const model = mockModel({ doGenerate: [answer("A cat.")] });
    await recorder.at.trace("agent", () =>
      generateText({
        model: traced(model, recorder.at),
        headers: { authorization: "Bearer secret" },
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "What is this?" },
              { type: "file", mediaType: "image/png", data: new Uint8Array([1, 2, 3]) },
            ],
          },
        ],
      }),
    );
    const llm = ofKind(await recorder.sent(), "llm")[0];
    const text = JSON.stringify(llm?.input);
    assert.match(text, /"agenttrace\.bytes":3,"sha256":"039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81"/);
    assert.doesNotMatch(text, /secret|authorization/);
  });

  test("streamText read after the trace returned: its tools and next model call stay in the trace", async () => {
    const recorder = createTestTrace();
    const ran: string[] = [];
    const model = mockModel({
      doStream: [
        { stream: convertArrayToReadableStream(toolCallParts("call-1", "Oslo")) },
        { stream: convertArrayToReadableStream(answerParts("12C in Oslo.")) },
      ],
    });
    const at = recorder.at;
    // The trace returns the stream; it is read once the trace is over.
    const result = await at.trace("agent", () =>
      streamText({
        model: traced(model, at),
        tools: tracedTools(ran, at),
        prompt: "What is the weather in Oslo?",
        stopWhen: stepCountIs(3),
      }),
    );
    assert.equal(await result.text, "12C in Oslo.");

    const spans = await recorder.sent();
    const agent = only(spans, "agent");
    const [first, second] = ofKind(spans, "llm");
    const weather = only(spans, "weather");
    assert.deepEqual(ran, ["Oslo"]);
    for (const span of [first, weather, second]) {
      assert.equal(span?.traceId, agent.traceId);
      assert.equal(span?.parentSpanId, agent.spanId);
    }
    assert.equal(first?.inputTokens, 10);
    assert.deepEqual(first?.output, [
      { type: "tool-call", toolCallId: "call-1", toolName: "weather", input: '{"city": "Oslo"}' },
    ]);
    assert.deepEqual(second?.output, [
      { type: "reasoning", text: "Looked it up." },
      { type: "text", text: "12C in Oslo." },
    ]);
  });

  test("a tool run where its model call's context is lost still joins that call's trace", async () => {
    const recorder = createTestTrace();
    const at = recorder.at;
    const ran: string[] = [];
    const tools = tracedTools(ran, at);
    const { stream } = await at.trace("agent", () =>
      agentTraceMiddleware({ agentTrace: at }).wrapStream({
        doStream: async () => ({ stream: convertArrayToReadableStream(toolCallParts("call-9", "Oslo")) }),
        params: { prompt: [] },
        model: mockModel({}),
      }),
    );
    // The stream is read, and the tool run, outside the trace.
    const reader = stream.getReader();
    while (!(await reader.read()).done) {
      // Read to the end.
    }
    const execute = tools.weather.execute;
    assert.ok(execute);
    await execute({ city: "Oslo" }, { toolCallId: "call-9", messages: [] } as unknown as Parameters<typeof execute>[1]);

    const spans = await recorder.sent();
    assert.deepEqual(ran, ["Oslo"]);
    assert.equal(only(spans, "weather").parentSpanId, only(spans, "agent").spanId);
    assert.equal(only(spans, "chat mock-model-1").parentSpanId, only(spans, "agent").spanId);
  });

  test("a replay from the tool serves the model call before it, runs the tool, and blocks a new tool call after it", async () => {
    const { cassette } = await record(mockModel({ doGenerate: [askWeather("call-1", "Oslo"), answer("12C in Oslo.")] }));

    const replayer = createTestTrace();
    const ran: string[] = [];
    // After the replay point the model asks for another city.
    const model = mockModel({ doGenerate: [askWeather("call-2", "Bergen"), answer("Done.")] });
    const result = await replayer.at.replay({ cassette, fromSpanId: spanNamed(cassette, "weather").spanId }, () =>
      weatherAgent(replayer.at, model, tracedTools(ran, replayer.at)),
    );

    assert.equal(result.outcome.ok, true);
    // The first model call was served: the model was first called after the tool ran.
    assert.equal(model.doGenerateCalls.length, 2);
    assert.match(JSON.stringify(model.doGenerateCalls[0]?.prompt), /Oslo: 12C/);
    assert.deepEqual(ran, ["Oslo"]);
    assert.deepEqual(
      result.steps.map((step) => [step.name, step.mode]),
      [
        ["agent", "live"],
        ["chat mock-model-1", "cached"],
        ["weather", "live"],
        ["chat mock-model-1", "live"],
        ["weather", "blocked"],
        ["chat mock-model-1", "live"],
        ["finish", "live"],
      ],
    );
    const blocked = (await replayer.sent()).find((span) => span.name === "weather" && span.status === "error");
    assert.equal(blocked?.error?.type, "ReplayBlockedError");
    const served = ofKind(await replayer.sent(), "llm")[0];
    assert.equal(served?.attributes?.[REPLAY_MODE_ATTRIBUTE], "cached");
    assert.equal(served?.inputTokens, undefined);
  });

  test("parallel tool calls are served by their input, whatever order they start in", async () => {
    const { cassette } = await record(
      mockModel({ doGenerate: [askWeather("call-1", "Oslo", "Bergen"), answer("12C in both.")] }),
    );

    const replayer = createTestTrace();
    const ran: string[] = [];
    const tools = tracedTools(ran, replayer.at);
    const execute = tools.weather.execute;
    assert.ok(execute);
    // In the replay, Oslo's call starts after Bergen's.
    const reordered = {
      ...tools,
      weather: {
        ...tools.weather,
        execute: async (input: { city: string }, options: Parameters<typeof execute>[1]) => {
          if (input.city === "Oslo") {
            await delay(20);
          }
          return execute(input, options);
        },
      },
    };
    const model = mockModel({ doGenerate: [] });
    const result = await replayer.at.replay({ cassette, fromSpanId: spanNamed(cassette, "finish").spanId }, () =>
      weatherAgent(replayer.at, model, reordered),
    );

    assert.equal(result.outcome.ok, true);
    assert.deepEqual(result.divergences, []);
    assert.deepEqual(ran, []);
    assert.equal(model.doGenerateCalls.length, 0);
    const outputs = (await replayer.sent())
      .filter((span) => span.name === "weather")
      .map((span) => [span.input, span.output, span.attributes?.[REPLAY_MODE_ATTRIBUTE]]);
    assert.deepEqual(outputs, [
      [{ city: "Bergen" }, "Bergen: 12C", "cached"],
      [{ city: "Oslo" }, "Oslo: 12C", "cached"],
    ]);
  });

  test("a streamed call replays as the stream it was", async () => {
    const recorder = createTestTrace();
    const at = recorder.at;
    const agent = (trace: AgentTrace, model: MockLanguageModelV4, ran: string[]) =>
      trace.trace("agent", async () => {
        const result = streamText({
          model: traced(model, trace),
          tools: tracedTools(ran, trace),
          prompt: "What is the weather in Oslo?",
          stopWhen: stepCountIs(3),
        });
        const steps = await result.steps;
        return trace.span("finish", () => steps);
      });
    const live = await agent(
      at,
      mockModel({
        doStream: [
          { stream: convertArrayToReadableStream(toolCallParts("call-1", "Oslo")) },
          { stream: convertArrayToReadableStream(answerParts("12C in Oslo.")) },
        ],
      }),
      [],
    );
    const cassette = toCassette(await recorder.sent());

    const replayer = createTestTrace();
    const model = mockModel({ doStream: [] });
    const ran: string[] = [];
    const result = await replayer.at.replay({ cassette, fromSpanId: spanNamed(cassette, "finish").spanId }, () =>
      agent(replayer.at, model, ran),
    );
    assert.equal(result.outcome.ok, true);
    assert.equal(model.doStreamCalls.length, 0);
    assert.deepEqual(ran, []);
    const replayed = result.outcome.ok ? result.outcome.value : [];
    assert.deepEqual(replayed.map(stepSummary), live.map(stepSummary));
    assert.deepEqual(
      ofKind(await replayer.sent(), "llm").map((span) => span.output),
      cassette.spans.filter((span) => span.kind === "llm").map((span) => span.output),
    );
  });

  test("a model call's error is rethrown as recorded", async () => {
    const recorder = createTestTrace();
    const failing = mockModel({
      doGenerate: async () => {
        throw new Error("model overloaded");
      },
    });
    const run = (at: AgentTrace, model: MockLanguageModelV4) =>
      at.trace("agent", async () => {
        try {
          await generateText({ model: traced(model, at), prompt: "Hi", maxRetries: 0 });
          return "answered";
        } catch (error) {
          return at.span("finish", () => (error instanceof Error ? error.message : "?"));
        }
      });
    assert.equal(await run(recorder.at, failing), "model overloaded");
    const cassette = toCassette(await recorder.sent());
    const llm = cassette.spans.find((span) => span.kind === "llm");
    assert.equal(llm?.status, "error");

    const replayer = createTestTrace();
    const model = mockModel({ doGenerate: [] });
    const result = await replayer.at.replay({ cassette, fromSpanId: spanNamed(cassette, "finish").spanId }, () =>
      run(replayer.at, model),
    );
    assert.deepEqual(result.outcome, { ok: true, value: "model overloaded" });
    assert.equal(model.doGenerateCalls.length, 0);
  });
});

function toolCallParts(id: string, city: string): LanguageModelV4StreamPart[] {
  const input = `{"city": "${city}"}`;
  return [
    { type: "stream-start", warnings: [] },
    { type: "response-metadata", id: `resp-${id}`, modelId: "mock-model-1", timestamp: TIMESTAMP },
    { type: "tool-input-start", id, toolName: "weather" },
    { type: "tool-input-delta", id, delta: input.slice(0, 5) },
    { type: "tool-input-delta", id, delta: input.slice(5) },
    { type: "tool-input-end", id },
    { type: "tool-call", toolCallId: id, toolName: "weather", input },
    { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: usage(10, 5) },
  ];
}

function answerParts(text: string): LanguageModelV4StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "response-metadata", id: "resp-answer", modelId: "mock-model-1", timestamp: TIMESTAMP },
    { type: "reasoning-start", id: "r1" },
    { type: "reasoning-delta", id: "r1", delta: "Looked " },
    { type: "reasoning-delta", id: "r1", delta: "it up." },
    { type: "reasoning-end", id: "r1" },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: text.slice(0, 4) },
    { type: "text-delta", id: "t1", delta: text.slice(4) },
    { type: "text-end", id: "t1" },
    { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: usage(20, 7) },
  ];
}

/** What a step of streamText gives its caller, without generated ids. */
function stepSummary(step: {
  text: string;
  reasoningText: string | undefined;
  toolCalls: ReadonlyArray<{ toolCallId: string; toolName: string; input: unknown }>;
  toolResults: ReadonlyArray<{ toolCallId: string; output: unknown }>;
  finishReason: unknown;
  usage: unknown;
  response: { id: string; modelId: string; timestamp: Date };
}) {
  return {
    text: step.text,
    reasoningText: step.reasoningText,
    toolCalls: step.toolCalls.map(({ toolCallId, toolName, input }) => ({ toolCallId, toolName, input })),
    toolResults: step.toolResults.map(({ toolCallId, output }) => ({ toolCallId, output })),
    finishReason: step.finishReason,
    usage: step.usage,
    response: { id: step.response.id, modelId: step.response.modelId, timestamp: step.response.timestamp },
  };
}

describe("cached prompt tokens and provider names", () => {
  function cachedUsage(
    total: number,
    cacheRead: number | undefined,
    cacheWrite: number | undefined,
  ): LanguageModelV4Usage {
    return {
      inputTokens: { total, noCache: total - (cacheRead ?? 0) - (cacheWrite ?? 0), cacheRead, cacheWrite },
      outputTokens: { total: 4, text: 4, reasoning: undefined },
    };
  }

  function reply(modelUsage: LanguageModelV4Usage): LanguageModelV4GenerateResult {
    return {
      content: [{ type: "text", text: "Sales rose." }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: modelUsage,
      response: { id: "resp-cache", modelId: "served-model", timestamp: TIMESTAMP },
      warnings: [],
    };
  }

  async function generate(provider: string, modelUsage: LanguageModelV4Usage) {
    const recorder = createTestTrace();
    const model = new MockLanguageModelV4({ provider, modelId: "the-model", doGenerate: [reply(modelUsage)] });
    const live = await recorder.at.trace("agent", async () => {
      const result = await generateText({ model: traced(model, recorder.at), prompt: "Summarize." });
      return recorder.at.span("finish", () => result.usage);
    });
    const spans = await recorder.sent();
    return { live, spans, llm: ofKind(spans, "llm")[0] as ExportedSpan };
  }

  test("the cache read and write counts become the gen_ai cache attributes; inputTokens is the total", async () => {
    const { llm } = await generate("anthropic.messages", cachedUsage(113, 100, 3));
    assert.equal(llm.provider, "anthropic");
    assert.equal(llm.inputTokens, 113);
    assert.equal(llm.attributes?.["gen_ai.usage.cache_read.input_tokens"], 100);
    assert.equal(llm.attributes?.["gen_ai.usage.cache_creation.input_tokens"], 3);
  });

  test("a count the provider does not report is left out; 0 is kept", async () => {
    const { llm } = await generate("openai.responses", cachedUsage(1500, 0, undefined));
    assert.equal(llm.provider, "openai");
    assert.equal(llm.inputTokens, 1500);
    assert.equal(llm.attributes?.["gen_ai.usage.cache_read.input_tokens"], 0);
    assert.equal("gen_ai.usage.cache_creation.input_tokens" in (llm.attributes ?? {}), false);
  });

  test("a streamed call records the counts of its finish part", async () => {
    const recorder = createTestTrace();
    const model = new MockLanguageModelV4({
      provider: "openai.chat",
      modelId: "the-model",
      doStream: [
        {
          stream: convertArrayToReadableStream<LanguageModelV4StreamPart>([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "Rainy." },
            { type: "text-end", id: "t1" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: cachedUsage(1100, 1024, undefined),
            },
          ]),
        },
      ],
    });
    await recorder.at.trace("agent", async () => {
      const result = streamText({ model: traced(model, recorder.at), prompt: "Weather?" });
      return result.text;
    });
    const llm = ofKind(await recorder.sent(), "llm")[0];
    assert.equal(llm?.provider, "openai");
    assert.equal(llm?.inputTokens, 1100);
    assert.equal(llm?.attributes?.["gen_ai.usage.cache_read.input_tokens"], 1024);
  });

  test("a served call gives back the recorded usage, cache counts included, and its span records none", async () => {
    const { live, spans } = await generate("openai.chat", cachedUsage(2006, 1920, undefined));
    const cassette = toCassette(spans);
    const replayer = createTestTrace();
    const model = new MockLanguageModelV4({ provider: "openai.chat", modelId: "the-model", doGenerate: [] });
    const result = await replayer.at.replay({ cassette, fromSpanId: spanNamed(cassette, "finish").spanId }, () =>
      replayer.at.trace("agent", async () => {
        const replayed = await generateText({ model: traced(model, replayer.at), prompt: "Summarize." });
        return replayer.at.span("finish", () => replayed.usage);
      }),
    );
    assert.deepEqual(result.outcome, { ok: true, value: live });
    const served = ofKind(await replayer.sent(), "llm")[0];
    assert.equal(served?.attributes?.[REPLAY_MODE_ATTRIBUTE], "cached");
    assert.equal(served?.inputTokens, undefined);
    assert.equal("gen_ai.usage.cache_read.input_tokens" in (served?.attributes ?? {}), false);
  });

  test("@ai-sdk/openai-compatible: OpenAI's cache_write_tokens is recorded as the cache creation count", async () => {
    // The real provider package over a fake fetch: it maps prompt_tokens_details.cache_write_tokens
    // to inputTokens.cacheWrite. It does not pass on a TTL split, so none is recorded.
    const completion = {
      id: "chatcmpl-ai-sdk-write",
      object: "chat.completion",
      created: 1767225600,
      model: "gpt-5.6",
      choices: [{ index: 0, message: { role: "assistant", content: "Fine." }, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 3000,
        completion_tokens: 2,
        total_tokens: 3002,
        prompt_tokens_details: { cached_tokens: 100, cache_write_tokens: 2800 },
      },
    };
    const provider = createOpenAICompatible({
      name: "openai",
      baseURL: "http://openai.test/v1",
      fetch: async () =>
        new Response(JSON.stringify(completion), { status: 200, headers: { "content-type": "application/json" } }),
    });
    const recorder = createTestTrace();
    await recorder.at.trace("agent", async () => {
      const model = wrapLanguageModel({
        model: provider.chatModel("gpt-5.6"),
        middleware: agentTraceMiddleware({ agentTrace: recorder.at }),
      });
      return (await generateText({ model, prompt: "Review the contract." })).text;
    });
    const llm = ofKind(await recorder.sent(), "llm")[0];
    assert.equal(llm?.provider, "openai");
    assert.equal(llm?.inputTokens, 3000);
    assert.equal(llm?.attributes?.["gen_ai.usage.cache_read.input_tokens"], 100);
    assert.equal(llm?.attributes?.["gen_ai.usage.cache_creation.input_tokens"], 2800);
    const ttl = Object.keys(llm?.attributes ?? {}).filter((key) => key.startsWith("openai.usage."));
    assert.deepEqual(ttl, []);
  });

  test("provider ids: the part before the first dot, so OpenAI and Anthropic models name their vendor", async () => {
    const names: Record<string, string> = {};
    for (const id of ["openai.chat", "openai.responses", "anthropic.messages", "google.generative-ai", "ollama"]) {
      const { llm } = await generate(id, cachedUsage(10, undefined, undefined));
      names[id] = llm.provider ?? "";
    }
    assert.deepEqual(names, {
      "openai.chat": "openai",
      "openai.responses": "openai",
      "anthropic.messages": "anthropic",
      "google.generative-ai": "google",
      ollama: "ollama",
    });
  });
});