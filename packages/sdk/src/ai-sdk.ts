import { createHash } from "node:crypto";

import {
  CACHE_CREATION_TOKENS_ATTRIBUTE,
  CACHE_READ_TOKENS_ATTRIBUTE,
  FINISH_REASONS_ATTRIBUTE,
  RESPONSE_ID_ATTRIBUTE,
  STREAM_INCOMPLETE_ATTRIBUTE,
  resolveTracer,
  serveLlmCall,
  type LlmWrapperOptions,
} from "./llm/common";
import type { RecordedLlmCall } from "./llm/replay";
import { safeGet, toJsonValue } from "./serialize";
import type { RecordingSpan, SpanContext, StartSpanRequest, Tracer } from "./tracer";
import type { JsonObject } from "./types";

/**
 * The Vercel AI SDK integration (ai 7, language model specification v4):
 * a middleware that records every model call as an "llm" span, and
 * traceTools(), which records every tool execution as a "tool" span.
 *
 * The types below are the parts of the AI SDK's own types that AgentTrace
 * reads, declared here so that this package's types import nothing from
 * the AI SDK. agentTraceMiddleware() is assignable to the AI SDK's
 * LanguageModelV4Middleware, and traceTools() returns the tool set it is
 * given, with the same type.
 */

/** Options of agentTraceMiddleware() and traceTools(). */
export type AiSdkOptions = LlmWrapperOptions;

/** The parts of a language model (LanguageModelV4) the middleware reads. */
export interface AiSdkModelLike {
  readonly provider: string;
  readonly modelId: string;
}

/**
 * The call options (LanguageModelV4CallOptions) the middleware records.
 * Headers and the abort signal are never read.
 */
export interface AiSdkCallOptionsLike {
  prompt?: unknown;
  tools?: unknown;
  toolChoice?: unknown;
  maxOutputTokens?: unknown;
  temperature?: unknown;
  stopSequences?: unknown;
  topP?: unknown;
  topK?: unknown;
  presencePenalty?: unknown;
  frequencyPenalty?: unknown;
  responseFormat?: unknown;
  seed?: unknown;
  reasoning?: unknown;
  providerOptions?: unknown;
}

/** A model call's result (LanguageModelV4GenerateResult), as recorded. */
export interface AiSdkGenerateResultLike {
  content: readonly unknown[];
  finishReason?: unknown;
  usage?: unknown;
  providerMetadata?: unknown;
  response?: unknown;
}

/** A streamed model call's result (LanguageModelV4StreamResult). */
export interface AiSdkStreamResultLike {
  stream: ReadableStream<unknown>;
}

/** What wrapGenerate and wrapStream read of what they are called with, besides doGenerate or doStream. */
export interface AiSdkWrapOptions {
  params: AiSdkCallOptionsLike;
  model: AiSdkModelLike;
}

/**
 * The middleware agentTraceMiddleware() returns: a LanguageModelV4Middleware.
 * Each method returns what the model call returns (in a replay, a result
 * rebuilt from the recording).
 */
export interface AgentTraceMiddleware {
  readonly specificationVersion: "v4";
  wrapGenerate<R extends AiSdkGenerateResultLike>(
    options: AiSdkWrapOptions & { doGenerate: () => PromiseLike<R> },
  ): PromiseLike<R>;
  wrapStream<S extends AiSdkStreamResultLike>(
    options: AiSdkWrapOptions & { doStream: () => PromiseLike<S> },
  ): PromiseLike<S>;
}

/** A tool of an AI SDK tool set: traceTools() wraps its execute, if it has one. */
export interface AiSdkToolLike {
  execute?: (input: never, options: never) => unknown;
}

/** SDK attributes of an AI SDK model call, read back in a replay. */
export const AI_SDK_FINISH_REASON_ATTRIBUTE = "agenttrace.ai_sdk.finish_reason";
export const AI_SDK_USAGE_ATTRIBUTE = "agenttrace.ai_sdk.usage";
export const AI_SDK_RESPONSE_ATTRIBUTE = "agenttrace.ai_sdk.response";
export const AI_SDK_PROVIDER_METADATA_ATTRIBUTE = "agenttrace.ai_sdk.provider_metadata";

/** The call options recorded as an llm span's input, in this order. */
const INPUT_KEYS = [
  "prompt",
  "tools",
  "toolChoice",
  "maxOutputTokens",
  "temperature",
  "stopSequences",
  "topP",
  "topK",
  "presencePenalty",
  "frequencyPenalty",
  "responseFormat",
  "seed",
  "reasoning",
  "providerOptions",
] as const;

type Fields = Record<string, unknown>;

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function read(target: unknown, key: string): unknown {
  return typeof target === "object" && target !== null ? safeGet(target, key) : undefined;
}

/**
 * The provider's name: model.provider up to its first dot ("openai.chat"
 * is "openai"), the way the other integrations name providers.
 */
function providerName(model: AiSdkModelLike): string {
  const provider = read(model, "provider");
  if (typeof provider !== "string" || provider === "") {
    return "ai-sdk";
  }
  return provider.split(".")[0] || provider;
}

function modelIdOf(model: AiSdkModelLike): string | undefined {
  const modelId = read(model, "modelId");
  return typeof modelId === "string" && modelId !== "" ? modelId : undefined;
}

/**
 * A copy of a prompt or a model output that can be recorded: bytes become
 * `{ "agenttrace.bytes": length, "sha256": hex }` (the same bytes give the
 * same input, without storing them), URLs their text, dates ISO strings.
 */
export function recordableValue(value: unknown, depth = 0): unknown {
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
    const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
    return { "agenttrace.bytes": bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
  }
  if (value instanceof URL) {
    return value.href;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (depth > 64 || typeof value !== "object" || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => recordableValue(item, depth + 1));
  }
  const copy: Fields = {};
  for (const key of Object.keys(value)) {
    copy[key] = recordableValue(safeGet(value, key), depth + 1);
  }
  return copy;
}

/** A tool definition as recorded: what the model is told about it. */
function recordableTool(tool: unknown): unknown {
  if (!isRecord(tool) || read(tool, "type") !== "function") {
    return recordableValue(tool);
  }
  const recorded: Fields = { name: read(tool, "name") };
  const description = read(tool, "description");
  if (description !== undefined) {
    recorded.description = description;
  }
  recorded.inputSchema = recordableValue(read(tool, "inputSchema"));
  return recorded;
}

/** The llm span's input: the request, never its headers or abort signal. */
function callInput(params: AiSdkCallOptionsLike): Fields {
  const input: Fields = {};
  for (const key of INPUT_KEYS) {
    const value = read(params, key);
    if (value === undefined) {
      continue;
    }
    input[key] = key === "tools" && Array.isArray(value) ? value.map(recordableTool) : recordableValue(value);
  }
  return input;
}

/**
 * The context each tool call was asked for in: that of the model call
 * that returned it. A streamed call's tools, and the model call of the
 * next step, run while the stream is read, which may be outside that
 * context (the stream read after the trace returned it). They find their
 * place in the trace here, by toolCallId. Bounded: oldest entries go first.
 */
const toolCallContexts = new Map<string, { tracer: Tracer; context: SpanContext }>();
const MAX_TOOL_CALL_CONTEXTS = 1000;

function rememberToolParent(tracer: Tracer, context: SpanContext | undefined, part: unknown): void {
  if (context === undefined || read(part, "type") !== "tool-call") {
    return;
  }
  const toolCallId = read(part, "toolCallId");
  if (typeof toolCallId !== "string") {
    return;
  }
  toolCallContexts.delete(toolCallId);
  toolCallContexts.set(toolCallId, { tracer, context });
  if (toolCallContexts.size > MAX_TOOL_CALL_CONTEXTS) {
    const oldest = toolCallContexts.keys().next();
    if (oldest.done !== true) {
      toolCallContexts.delete(oldest.value);
    }
  }
}

function toolCallContext(tracer: Tracer, toolCallId: unknown): SpanContext | undefined {
  const entry = typeof toolCallId === "string" ? toolCallContexts.get(toolCallId) : undefined;
  return entry !== undefined && entry.tracer === tracer ? entry.context : undefined;
}

/**
 * The context a model call belongs in: the active one; with none (a
 * streamed step whose stream is read outside the trace), that of the
 * latest tool call in its prompt.
 */
function modelCallContext(tracer: Tracer, params: AiSdkCallOptionsLike): SpanContext | undefined {
  const active = tracer.storage.getStore();
  const prompt = read(params, "prompt");
  if (active !== undefined || !Array.isArray(prompt)) {
    return active;
  }
  for (let message = prompt.length - 1; message >= 0; message -= 1) {
    const content = read(prompt[message], "content");
    if (!Array.isArray(content)) {
      continue;
    }
    for (let part = content.length - 1; part >= 0; part -= 1) {
      const context = toolCallContext(tracer, read(content[part], "toolCallId"));
      if (context !== undefined) {
        return context;
      }
    }
  }
  return undefined;
}

/** Usage with every field the AI SDK reads, from a recorded or reported usage. */
function fullUsage(usage: unknown, fallback: RecordedLlmCall["usage"] | undefined): Fields {
  const input = read(usage, "inputTokens");
  const output = read(usage, "outputTokens");
  const count = (value: unknown) => (typeof value === "number" ? value : undefined);
  const full: Fields = {
    inputTokens: {
      total: count(read(input, "total")) ?? fallback?.inputTokens ?? undefined,
      noCache: count(read(input, "noCache")),
      cacheRead: count(read(input, "cacheRead")),
      cacheWrite: count(read(input, "cacheWrite")),
    },
    outputTokens: {
      total: count(read(output, "total")) ?? fallback?.outputTokens ?? undefined,
      text: count(read(output, "text")),
      reasoning: count(read(output, "reasoning")),
    },
  };
  const raw = read(usage, "raw");
  if (isRecord(raw)) {
    full.raw = raw;
  }
  return full;
}

/** Records a model call's result on its span: output, model, usage and the SDK attributes. */
function recordResult(
  span: RecordingSpan,
  model: AiSdkModelLike,
  result: {
    content: readonly unknown[];
    finishReason: unknown;
    usage: unknown;
    providerMetadata: unknown;
    response: unknown;
  },
): void {
  span.setOutput(result.content.map((part) => recordableValue(part)));
  const responseModel = read(result.response, "modelId");
  span.setModel(typeof responseModel === "string" ? responseModel : modelIdOf(model), providerName(model));

  const usage = result.usage;
  const inputTokens = read(usage, "inputTokens");
  // inputTokens.total counts every prompt token, cached ones included; the
  // cache parts are kept as attributes, as the OpenAI and Anthropic wrappers do.
  span.setUsage({
    inputTokens: read(inputTokens, "total"),
    outputTokens: read(read(usage, "outputTokens"), "total"),
  });
  for (const [key, attribute] of [
    ["cacheRead", CACHE_READ_TOKENS_ATTRIBUTE],
    ["cacheWrite", CACHE_CREATION_TOKENS_ATTRIBUTE],
  ] as const) {
    const count = read(inputTokens, key);
    if (typeof count === "number" && Number.isFinite(count)) {
      span.setSdkAttribute(attribute, count);
    }
  }
  const usageJson = toJsonValue(usage);
  if (usageJson !== undefined) {
    span.setSdkAttribute(AI_SDK_USAGE_ATTRIBUTE, usageJson);
  }

  const finishReason = result.finishReason;
  const unified = read(finishReason, "unified");
  if (typeof unified === "string") {
    const raw = read(finishReason, "raw");
    span.setSdkAttribute(AI_SDK_FINISH_REASON_ATTRIBUTE, typeof raw === "string" ? { unified, raw } : { unified });
    span.setSdkAttribute(FINISH_REASONS_ATTRIBUTE, [unified]);
  }

  const response: JsonObject = {};
  const id = read(result.response, "id");
  if (typeof id === "string") {
    response.id = id;
    span.setSdkAttribute(RESPONSE_ID_ATTRIBUTE, id);
  }
  if (typeof responseModel === "string") {
    response.modelId = responseModel;
  }
  const timestamp = read(result.response, "timestamp");
  if (timestamp instanceof Date && !Number.isNaN(timestamp.getTime())) {
    response.timestamp = timestamp.toISOString();
  }
  if (Object.keys(response).length > 0) {
    span.setSdkAttribute(AI_SDK_RESPONSE_ATTRIBUTE, response);
  }

  const providerMetadata = toJsonValue(result.providerMetadata);
  if (providerMetadata !== undefined && providerMetadata !== null) {
    span.setSdkAttribute(AI_SDK_PROVIDER_METADATA_ATTRIBUTE, providerMetadata);
  }
}

/** A recorded model call as the result doGenerate would return. */
function generateResult(call: RecordedLlmCall): Fields {
  const attributes = call.attributes;
  const content = Array.isArray(call.output) ? call.output.map((part) => recordableValue(part)) : [];
  const finish = attributes[AI_SDK_FINISH_REASON_ATTRIBUTE];
  const unified = read(finish, "unified");
  const raw = read(finish, "raw");
  const result: Fields = {
    content,
    finishReason: {
      unified: typeof unified === "string" ? unified : "other",
      raw: typeof raw === "string" ? raw : undefined,
    },
    usage: fullUsage(attributes[AI_SDK_USAGE_ATTRIBUTE], call.usage),
    warnings: [],
  };
  const providerMetadata = attributes[AI_SDK_PROVIDER_METADATA_ATTRIBUTE];
  if (isRecord(providerMetadata)) {
    result.providerMetadata = providerMetadata;
  }
  const recorded = attributes[AI_SDK_RESPONSE_ATTRIBUTE];
  const response: Fields = {};
  for (const key of ["id", "modelId"] as const) {
    const value = read(recorded, key);
    if (typeof value === "string") {
      response[key] = value;
    }
  }
  const timestamp = read(recorded, "timestamp");
  if (typeof timestamp === "string" && !Number.isNaN(Date.parse(timestamp))) {
    response.timestamp = new Date(timestamp);
  }
  if (Object.keys(response).length > 0) {
    result.response = response;
  }
  return result;
}

/**
 * A recorded model call as the parts doStream would stream: stream-start,
 * response-metadata, each content part (text and reasoning as start, delta
 * and end; a tool call's input as tool-input parts, then the call), finish.
 */
export function replayedStreamParts(call: RecordedLlmCall): Fields[] {
  const result = generateResult(call);
  const parts: Fields[] = [{ type: "stream-start", warnings: [] }];
  if (isRecord(result.response)) {
    parts.push({ type: "response-metadata", ...result.response });
  }
  const content = Array.isArray(result.content) ? result.content : [];
  content.forEach((part, index) => {
    if (!isRecord(part)) {
      return;
    }
    const type = part.type;
    if ((type === "text" || type === "reasoning") && typeof part.text === "string") {
      const { type: _type, text, ...rest } = part;
      const id = String(index);
      parts.push({ type: `${type}-start`, id });
      if (text !== "") {
        parts.push({ type: `${type}-delta`, id, delta: text });
      }
      parts.push({ type: `${type}-end`, id, ...rest });
      return;
    }
    if (type === "tool-call" && typeof part.toolCallId === "string" && typeof part.input === "string") {
      const start: Fields = { type: "tool-input-start", id: part.toolCallId, toolName: part.toolName };
      for (const key of ["providerExecuted", "dynamic"] as const) {
        if (part[key] !== undefined) {
          start[key] = part[key];
        }
      }
      parts.push(start);
      parts.push({ type: "tool-input-delta", id: part.toolCallId, delta: part.input });
      parts.push({ type: "tool-input-end", id: part.toolCallId });
    }
    parts.push(part);
  });
  const finish: Fields = { type: "finish", usage: result.usage, finishReason: result.finishReason };
  if (result.providerMetadata !== undefined) {
    finish.providerMetadata = result.providerMetadata;
  }
  parts.push(finish);
  return parts;
}

function streamOf(parts: readonly unknown[]): ReadableStream<unknown> {
  let next = 0;
  return new ReadableStream<unknown>(
    {
      pull(controller) {
        if (next < parts.length) {
          controller.enqueue(parts[next]);
          next += 1;
        } else {
          controller.close();
        }
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * Collects a streamed model call's parts into what doGenerate would have
 * returned: the content in the order its parts started, and the finish.
 */
class StreamCollector {
  readonly content: Fields[] = [];
  private readonly open = new Map<string, Fields>();
  finishReason: unknown;
  usage: unknown;
  providerMetadata: unknown;
  readonly response: Fields = {};
  error: { value: unknown } | undefined;

  add(part: unknown): void {
    if (!isRecord(part) || typeof part.type !== "string") {
      return;
    }
    const { type } = part;
    switch (type) {
      case "text-start":
      case "reasoning-start":
      case "text-delta":
      case "reasoning-delta":
      case "text-end":
      case "reasoning-end": {
        const [kind, step] = type.split("-") as [string, string];
        const key = `${kind}:${String(part.id)}`;
        let block = this.open.get(key);
        if (block === undefined) {
          block = { type: kind, text: "" };
          this.content.push(block);
          this.open.set(key, block);
        }
        const { type: _type, id: _id, delta, ...rest } = part;
        if (step === "delta") {
          if (typeof delta === "string") {
            block.text = `${String(block.text)}${delta}`;
          }
        } else {
          Object.assign(block, rest);
        }
        if (step === "end") {
          this.open.delete(key);
        }
        return;
      }
      case "tool-input-start":
      case "tool-input-delta":
      case "tool-input-end":
        // The tool-call part that follows holds the whole input.
        return;
      case "stream-start":
      case "ping":
      case "raw":
        return;
      case "response-metadata":
        for (const key of ["id", "modelId", "timestamp"] as const) {
          if (part[key] !== undefined) {
            this.response[key] = part[key];
          }
        }
        return;
      case "finish":
        this.finishReason = part.finishReason;
        this.usage = part.usage;
        this.providerMetadata = part.providerMetadata;
        return;
      case "error":
        this.error = { value: part.error };
        return;
      default:
        this.content.push({ ...part });
    }
  }
}

/**
 * The model's stream, read through: every part reaches the caller as it
 * was, and is collected on the way. The span ends when the stream ends
 * (with an in-stream error part: as failed), fails or is cancelled (both
 * marked incomplete). Pulls only when the caller reads.
 */
function recordStream(
  source: ReadableStream<unknown>,
  span: RecordingSpan,
  model: AiSdkModelLike,
  tracer: Tracer,
  parent: SpanContext | undefined,
): ReadableStream<unknown> {
  const reader = source.getReader();
  const collector = new StreamCollector();
  let finished = false;
  const finish = (outcome: { ok: true } | { ok: false; error: unknown }, incomplete: boolean) => {
    if (finished) {
      return;
    }
    finished = true;
    try {
      recordResult(span, model, {
        content: collector.content,
        finishReason: collector.finishReason,
        usage: collector.usage,
        providerMetadata: collector.providerMetadata,
        response: collector.response,
      });
      if (incomplete) {
        span.setSdkAttribute(STREAM_INCOMPLETE_ATTRIBUTE, true);
      }
    } catch (error) {
      tracer.report("internal", "Could not read a streamed AI SDK model call", error);
    }
    if (!outcome.ok) {
      span.end({ ok: false, error: outcome.error });
    } else if (collector.error !== undefined) {
      span.end({ ok: false, error: collector.error.value });
    } else {
      span.end({ ok: true, value: undefined });
    }
  };

  return new ReadableStream<unknown>(
    {
      async pull(controller) {
        let read: Awaited<ReturnType<typeof reader.read>>;
        try {
          read = await reader.read();
        } catch (error) {
          finish({ ok: false, error }, true);
          controller.error(error);
          return;
        }
        if (read.done) {
          finish({ ok: true }, false);
          controller.close();
          return;
        }
        try {
          collector.add(read.value);
          rememberToolParent(tracer, parent, read.value);
        } catch (error) {
          tracer.report("internal", "Could not read a streamed AI SDK part", error);
        }
        controller.enqueue(read.value);
      },
      cancel(reason) {
        finish({ ok: true }, true);
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

/** Starts the llm span of a model call; undefined when the call goes untraced. */
function startModelSpan(
  tracer: Tracer,
  params: AiSdkCallOptionsLike,
  model: AiSdkModelLike,
): RecordingSpan | undefined {
  try {
    const modelId = modelIdOf(model);
    const span = tracer.startSpan({
      name: modelId === undefined ? "chat" : `chat ${modelId}`,
      kind: "llm",
      input: { value: callInput(params) },
      newTrace: false,
      canServe: true,
    });
    span?.setModel(modelId, providerName(model));
    return span;
  } catch (error) {
    tracer.report("internal", "Could not start an LLM span; the call runs untraced", error);
    return undefined;
  }
}

function traced(tracer: Tracer | undefined): tracer is Tracer {
  return tracer !== undefined && tracer.active;
}

/**
 * A Vercel AI SDK middleware that records every model call as an "llm"
 * span: the prompt, tools and settings as input (never headers), the
 * content as output, the model, provider and token usage. In a replay, a
 * call before the replay point is served from the recording instead of
 * reaching the model.
 *
 * ```ts
 * const model = wrapLanguageModel({ model: openai("gpt-4.1"), middleware: agentTraceMiddleware() });
 * ```
 */
export function agentTraceMiddleware(options?: AiSdkOptions): AgentTraceMiddleware {
  return {
    specificationVersion: "v4",

    async wrapGenerate<R extends AiSdkGenerateResultLike>({
      doGenerate,
      params,
      model,
    }: AiSdkWrapOptions & { doGenerate: () => PromiseLike<R> }): Promise<R> {
      const tracer = resolveTracer(options);
      if (!traced(tracer)) {
        return doGenerate();
      }
      const parent = modelCallContext(tracer, params);
      const span =
        parent === undefined
          ? startModelSpan(tracer, params, model)
          : tracer.storage.run(parent, () => startModelSpan(tracer, params, model));
      if (span === undefined) {
        return doGenerate();
      }
      const replay = span.replay;
      if (replay !== undefined && replay.action !== "run") {
        const served = serveLlmCall(span, replay, providerName(model));
        if (!served.ok) {
          throw served.error;
        }
        const result = generateResult(served.call);
        for (const part of result.content as unknown[]) {
          rememberToolParent(tracer, parent, part);
        }
        // Rebuilt from what a doGenerate of this model returned.
        return result as unknown as R;
      }

      let result: R;
      try {
        result = await tracer.storage.run(span.context, doGenerate);
      } catch (error) {
        span.end({ ok: false, error });
        throw error;
      }
      try {
        const content = Array.isArray(result.content) ? result.content : [];
        recordResult(span, model, {
          content,
          finishReason: result.finishReason,
          usage: result.usage,
          providerMetadata: result.providerMetadata,
          response: result.response,
        });
        for (const part of content) {
          rememberToolParent(tracer, parent, part);
        }
      } catch (error) {
        tracer.report("internal", "Could not read an AI SDK model call's result", error);
      }
      span.end({ ok: true, value: undefined });
      return result;
    },

    async wrapStream<S extends AiSdkStreamResultLike>({
      doStream,
      params,
      model,
    }: AiSdkWrapOptions & { doStream: () => PromiseLike<S> }): Promise<S> {
      const tracer = resolveTracer(options);
      if (!traced(tracer)) {
        return doStream();
      }
      const parent = modelCallContext(tracer, params);
      const span =
        parent === undefined
          ? startModelSpan(tracer, params, model)
          : tracer.storage.run(parent, () => startModelSpan(tracer, params, model));
      if (span === undefined) {
        return doStream();
      }
      const replay = span.replay;
      if (replay !== undefined && replay.action !== "run") {
        const served = serveLlmCall(span, replay, providerName(model));
        if (!served.ok) {
          throw served.error;
        }
        const parts = replayedStreamParts(served.call);
        for (const part of parts) {
          rememberToolParent(tracer, parent, part);
        }
        // Rebuilt from the parts a doStream of this model streamed.
        return { stream: streamOf(parts) } as unknown as S;
      }

      let result: S;
      try {
        result = await tracer.storage.run(span.context, doStream);
      } catch (error) {
        span.end({ ok: false, error });
        throw error;
      }
      let stream: ReadableStream<unknown>;
      try {
        stream = recordStream(result.stream, span, model, tracer, parent);
      } catch (error) {
        tracer.report("internal", "Could not read an AI SDK model stream", error);
        span.end({ ok: true, value: undefined });
        return result;
      }
      return { ...result, stream };
    },
  };
}

/**
 * The tool set, with each tool's execute recorded as a "tool" span named
 * after the tool's key, its input (execute's first argument) as the span's
 * input. In a replay, a tool before the replay point is served from the
 * recording; after it, it runs only if allowed by liveTools. Tools without
 * an execute are returned as they are.
 *
 * ```ts
 * await generateText({ model, tools: traceTools({ weather: tool({ ... }) }), prompt });
 * ```
 */
export function traceTools<T extends Record<string, AiSdkToolLike>>(tools: T, options?: AiSdkOptions): T {
  const wrapped: Record<string, AiSdkToolLike> = {};
  for (const name of Object.keys(tools)) {
    const tool = tools[name] as AiSdkToolLike;
    const execute = isRecord(tool) ? safeGet(tool, "execute") : undefined;
    wrapped[name] = typeof execute === "function" ? { ...tool, execute: tracedExecute(name, execute, options) } : tool;
  }
  return wrapped as T;
}

function tracedExecute(
  name: string,
  execute: Function,
  options: AiSdkOptions | undefined,
): (input: never, options: never) => unknown {
  return function (this: unknown, ...args: unknown[]): unknown {
    const tracer = resolveTracer(options);
    if (!traced(tracer)) {
      return Reflect.apply(execute, this, args);
    }
    const request: StartSpanRequest = {
      name,
      kind: "tool",
      input: { value: args[0] },
      newTrace: false,
      returnsPromise: true,
      canServe: true,
    };
    const run = () => tracer.run(request, () => Reflect.apply(execute, this, args));
    // Where the model call that asked for this tool call was made: a
    // streamed call's tools may run where that context is lost.
    const parent = toolCallContext(tracer, read(args[1], "toolCallId"));
    return parent === undefined ? run() : tracer.storage.run(parent, run);
  };
}
