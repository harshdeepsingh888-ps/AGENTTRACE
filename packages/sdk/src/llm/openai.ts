import { safeGet } from "../serialize";
import type { RecordingSpan } from "../tracer";
import {
  asArray,
  FINISH_REASONS_ATTRIBUTE,
  isRecord,
  patchMethod,
  readNumber,
  readString,
  recordOpenAIUsage,
  recordServiceTier,
  replayCachedDetails,
  replayServiceTier,
  resourceAt,
  RESPONSE_ID_ATTRIBUTE,
  type LlmAdapter,
  type LlmWrapperOptions,
  type StreamAccumulator,
} from "./common";
import { openAIResponsesAdapter } from "./openai-responses";
import {
  createdSeconds,
  recordedFinishReasons,
  recordedId,
  recordedModel,
  type RecordedLlmCall,
} from "./replay";

/** The part of an OpenAI client this wraps; the openai package is not needed. */
export interface OpenAIClientLike {
  chat: { completions: { create: (...args: never[]) => unknown } };
  /** The Responses API, traced too when the client has it. */
  responses?: { create: (...args: never[]) => unknown };
}

function recordUsage(span: RecordingSpan, usage: unknown): void {
  recordOpenAIUsage(span, usage, {
    input: "prompt_tokens",
    output: "completion_tokens",
    details: "prompt_tokens_details",
  });
}

/** The assistant message, or one per choice when n > 1. */
function choicesOutput(messages: unknown[]): unknown {
  return messages.length === 1 ? messages[0] : messages;
}

function recordFinishReasons(span: RecordingSpan, reasons: Array<string | undefined>): void {
  const known = reasons.filter((reason): reason is string => reason !== undefined);
  if (known.length > 0) {
    span.setSdkAttribute(FINISH_REASONS_ATTRIBUTE, known);
  }
}

interface ToolCallState {
  id?: string;
  type?: string;
  name: string;
  arguments: string;
}

interface ChoiceState {
  role?: string;
  content: string;
  sawContent: boolean;
  refusal: string;
  toolCalls: Map<number, ToolCallState>;
  finishReason?: string;
}

/** Rebuilds the message(s) of a chat completion from its chunks. */
function createAccumulator(): StreamAccumulator {
  const choices = new Map<number, ChoiceState>();
  let model: string | undefined;
  let id: string | undefined;
  let usage: unknown;
  let serviceTier: string | undefined;

  return {
    add(chunk) {
      if (!isRecord(chunk)) {
        return;
      }
      model = readString(chunk, "model") ?? model;
      id = readString(chunk, "id") ?? id;
      // Every chunk can say it; the last one that does has the final word.
      serviceTier = readString(chunk, "service_tier") ?? serviceTier;
      const chunkUsage = safeGet(chunk, "usage");
      if (isRecord(chunkUsage)) {
        usage = chunkUsage;
      }

      for (const choice of asArray(safeGet(chunk, "choices"))) {
        if (!isRecord(choice)) {
          continue;
        }
        const index = readNumber(choice, "index") ?? 0;
        let state = choices.get(index);
        if (state === undefined) {
          state = { content: "", sawContent: false, refusal: "", toolCalls: new Map() };
          choices.set(index, state);
        }
        state.finishReason = readString(choice, "finish_reason") ?? state.finishReason;

        const delta = safeGet(choice, "delta");
        if (!isRecord(delta)) {
          continue;
        }
        state.role = readString(delta, "role") ?? state.role;
        const content = readString(delta, "content");
        if (content !== undefined) {
          state.content += content;
          state.sawContent = true;
        }
        state.refusal += readString(delta, "refusal") ?? "";

        for (const call of asArray(safeGet(delta, "tool_calls"))) {
          if (!isRecord(call)) {
            continue;
          }
          const callIndex = readNumber(call, "index") ?? 0;
          let toolCall = state.toolCalls.get(callIndex);
          if (toolCall === undefined) {
            toolCall = { name: "", arguments: "" };
            state.toolCalls.set(callIndex, toolCall);
          }
          toolCall.id = readString(call, "id") ?? toolCall.id;
          toolCall.type = readString(call, "type") ?? toolCall.type;
          const fn = safeGet(call, "function");
          if (isRecord(fn)) {
            toolCall.name += readString(fn, "name") ?? "";
            toolCall.arguments += readString(fn, "arguments") ?? "";
          }
        }
      }
    },

    finish(span) {
      span.setModel(model);
      recordUsage(span, usage);
      recordServiceTier(span, serviceTier);
      if (id !== undefined) {
        span.setSdkAttribute(RESPONSE_ID_ATTRIBUTE, id);
      }

      const ordered = [...choices.entries()].sort(([a], [b]) => a - b).map(([, state]) => state);
      recordFinishReasons(
        span,
        ordered.map((state) => state.finishReason),
      );
      if (ordered.length === 0) {
        return;
      }
      span.setOutput(
        choicesOutput(
          ordered.map((state) => {
            const message: Record<string, unknown> = {
              role: state.role ?? "assistant",
              content: state.sawContent ? state.content : null,
            };
            if (state.refusal !== "") {
              message.refusal = state.refusal;
            }
            if (state.toolCalls.size > 0) {
              message.tool_calls = [...state.toolCalls.entries()]
                .sort(([a], [b]) => a - b)
                .map(([, call]) => ({
                  id: call.id,
                  type: call.type ?? "function",
                  function: { name: call.name, arguments: call.arguments },
                }));
            }
            return message;
          }),
        ),
      );
    },
  };
}

/** The recorded assistant message(s): one per choice. */
function recordedMessages(output: unknown): Record<string, unknown>[] {
  if (Array.isArray(output)) {
    return output.filter(isRecord);
  }
  return isRecord(output) ? [output] : [];
}

/** A recording of the whole response (one without choices) is served as it is. */
function isWholeCompletion(output: unknown): boolean {
  return isRecord(output) && Array.isArray(safeGet(output, "choices"));
}

function replayUsage(call: RecordedLlmCall): Record<string, unknown> {
  const prompt = call.usage.inputTokens ?? 0;
  const completion = call.usage.outputTokens ?? 0;
  const usage: Record<string, unknown> = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
  };
  const details = replayCachedDetails(call);
  if (details !== undefined) {
    usage.prompt_tokens_details = details;
  }
  return usage;
}

/** A chat.completion rebuilt from a recorded call. */
function replayCompletion(call: RecordedLlmCall, params: Record<string, unknown> | undefined): unknown {
  if (isWholeCompletion(call.output)) {
    return call.output;
  }
  const reasons = recordedFinishReasons(call);
  return {
    id: recordedId(call, "chatcmpl-replay-"),
    object: "chat.completion",
    created: createdSeconds(call),
    model: recordedModel(call, params),
    choices: recordedMessages(call.output).map((message, index) => ({
      index,
      message,
      finish_reason: reasons[index] ?? "stop",
      logprobs: null,
    })),
    usage: replayUsage(call),
    ...replayServiceTier(call),
  };
}

/**
 * The chunks of a recorded completion: per choice, its role and content,
 * its tool calls whole, then its finish reason; and a final usage chunk
 * when the request asked for one (stream_options.include_usage).
 */
function replayChunks(call: RecordedLlmCall, params: Record<string, unknown> | undefined): unknown[] {
  const base = {
    id: recordedId(call, "chatcmpl-replay-"),
    object: "chat.completion.chunk",
    created: createdSeconds(call),
    model: recordedModel(call, params),
    ...replayServiceTier(call),
  };
  const reasons = recordedFinishReasons(call);
  const chunk = (index: number, delta: Record<string, unknown>, finishReason: string | null) => ({
    ...base,
    choices: [{ index, delta, logprobs: null, finish_reason: finishReason }],
  });

  const chunks: unknown[] = [];
  recordedMessages(call.output).forEach((message, index) => {
    const content = safeGet(message, "content");
    const first: Record<string, unknown> = {
      role: readString(message, "role") ?? "assistant",
      content: typeof content === "string" ? content : null,
    };
    const refusal = readString(message, "refusal");
    if (refusal !== undefined && refusal !== "") {
      first.refusal = refusal;
    }
    chunks.push(chunk(index, first, null));

    const toolCalls = asArray(safeGet(message, "tool_calls")).filter(isRecord);
    if (toolCalls.length > 0) {
      chunks.push(
        chunk(
          index,
          {
            tool_calls: toolCalls.map((toolCall, callIndex) => {
              const fn = safeGet(toolCall, "function");
              return {
                index: callIndex,
                id: readString(toolCall, "id"),
                type: readString(toolCall, "type") ?? "function",
                function: {
                  name: isRecord(fn) ? (readString(fn, "name") ?? "") : "",
                  arguments: isRecord(fn) ? (readString(fn, "arguments") ?? "") : "",
                },
              };
            }),
          },
          null,
        ),
      );
    }
    chunks.push(chunk(index, {}, reasons[index] ?? "stop"));
  });

  const streamOptions = params === undefined ? undefined : safeGet(params, "stream_options");
  if (isRecord(streamOptions) && safeGet(streamOptions, "include_usage") === true) {
    chunks.push({ ...base, choices: [], usage: replayUsage(call) });
  }
  return chunks;
}

export const openAIAdapter: LlmAdapter = {
  provider: "openai",

  recordResponse(span, response) {
    if (!isRecord(response)) {
      if (response !== undefined) {
        span.setOutput(response);
      }
      return;
    }
    span.setModel(readString(response, "model"));
    recordUsage(span, safeGet(response, "usage"));
    recordServiceTier(span, readString(response, "service_tier"));
    const id = readString(response, "id");
    if (id !== undefined) {
      span.setSdkAttribute(RESPONSE_ID_ATTRIBUTE, id);
    }

    const choices = asArray(safeGet(response, "choices")).filter(isRecord);
    if (choices.length === 0) {
      span.setOutput(response);
      return;
    }
    recordFinishReasons(
      span,
      choices.map((choice) => readString(choice, "finish_reason")),
    );
    span.setOutput(choicesOutput(choices.map((choice) => safeGet(choice, "message"))));
  },

  createStreamAccumulator: createAccumulator,
  replayResponse: replayCompletion,
  replayEvents: replayChunks,
};

/**
 * Traces client.chat.completions.create and client.responses.create:
 * each call becomes an "llm" span named "chat <model>", with the request
 * as input, the assistant message(s) or the response's output items as
 * output, and token usage. Streaming responses are traced as they are
 * consumed. Patches the client in place and returns it; wrapping the same
 * client twice has no further effect.
 */
export function wrapOpenAI<T extends OpenAIClientLike>(client: T, options?: LlmWrapperOptions): T {
  patchMethod(resourceAt(client, ["chat", "completions"]), "create", openAIAdapter, options);
  patchMethod(resourceAt(client, ["responses"]), "create", openAIResponsesAdapter, options);
  return client;
}
