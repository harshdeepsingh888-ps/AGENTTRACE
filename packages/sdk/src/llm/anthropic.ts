import { safeGet } from "../serialize";
import type { RecordingSpan } from "../tracer";
import {
  asArray,
  FINISH_REASONS_ATTRIBUTE,
  isRecord,
  patchMethod,
  readNumber,
  readString,
  resourceAt,
  RESPONSE_ID_ATTRIBUTE,
  type LlmAdapter,
  type LlmWrapperOptions,
  type StreamAccumulator,
} from "./common";

/** The part of an Anthropic client this wraps; @anthropic-ai/sdk is not needed. */
export interface AnthropicClientLike {
  messages: { create: (...args: never[]) => unknown };
  /** The beta Messages API, traced too when the client has it. */
  beta?: { messages?: { create: (...args: never[]) => unknown } };
}
const CACHE_READ_TOKENS = "gen_ai.usage.cache_read.input_tokens";
const CACHE_CREATION_TOKENS = "gen_ai.usage.cache_creation.input_tokens";

/**
 * Anthropic counts cached prompt tokens apart from input_tokens; the span's
 * inputTokens is their sum (every token of the prompt, as for OpenAI), and
 * the cache parts are kept as attributes.
 */
function recordInputUsage(span: RecordingSpan, usage: Record<string, unknown>): void {
  const input = readNumber(usage, "input_tokens");
  const cacheRead = readNumber(usage, "cache_read_input_tokens");
  const cacheCreation = readNumber(usage, "cache_creation_input_tokens");
  if (input !== undefined || cacheRead !== undefined || cacheCreation !== undefined) {
    span.setUsage({ inputTokens: (input ?? 0) + (cacheRead ?? 0) + (cacheCreation ?? 0) });
  }
  if (cacheRead !== undefined) {
    span.setSdkAttribute(CACHE_READ_TOKENS, cacheRead);
  }
  if (cacheCreation !== undefined) {
    span.setSdkAttribute(CACHE_CREATION_TOKENS, cacheCreation);
  }
}

function recordMessageFields(span: RecordingSpan, message: Record<string, unknown>): void {
  span.setModel(readString(message, "model"));
  const id = readString(message, "id");
  if (id !== undefined) {
    span.setSdkAttribute(RESPONSE_ID_ATTRIBUTE, id);
  }
}

function recordStopReason(span: RecordingSpan, stopReason: string | undefined): void {
  if (stopReason !== undefined) {
    span.setSdkAttribute(FINISH_REASONS_ATTRIBUTE, [stopReason]);
  }
}

interface BlockState {
  block: Record<string, unknown>;
  /** input_json_delta pieces of a tool_use block, parsed at the end. */
  partialJson: string;
}

/** Rebuilds the message from its stream events. */
function createAccumulator(): StreamAccumulator {
  const blocks = new Map<number, BlockState>();
  let message: Record<string, unknown> | undefined;
  let stopReason: string | undefined;
  let inputUsage: Record<string, unknown> | undefined;
  let outputTokens: number | undefined;

  return {
    add(event) {
      if (!isRecord(event)) {
        return;
      }
      const type = readString(event, "type");
      const index = readNumber(event, "index") ?? 0;

      if (type === "message_start") {
        const started = safeGet(event, "message");
        if (isRecord(started)) {
          message = started;
          const usage = safeGet(started, "usage");
          if (isRecord(usage)) {
            inputUsage = usage;
            outputTokens = readNumber(usage, "output_tokens") ?? outputTokens;
          }
        }
      } else if (type === "content_block_start") {
        const block = safeGet(event, "content_block");
        if (isRecord(block)) {
          blocks.set(index, { block: { ...block }, partialJson: "" });
        }
      } else if (type === "content_block_delta") {
        const state = blocks.get(index);
        const delta = safeGet(event, "delta");
        if (state === undefined || !isRecord(delta)) {
          return;
        }
        const deltaType = readString(delta, "type");
        if (deltaType === "text_delta") {
          state.block.text = `${readString(state.block, "text") ?? ""}${readString(delta, "text") ?? ""}`;
        } else if (deltaType === "input_json_delta") {
          state.partialJson += readString(delta, "partial_json") ?? "";
        } else if (deltaType === "thinking_delta") {
          state.block.thinking = `${readString(state.block, "thinking") ?? ""}${readString(delta, "thinking") ?? ""}`;
        } else if (deltaType === "signature_delta") {
          state.block.signature = readString(delta, "signature") ?? state.block.signature;
        }
      } else if (type === "message_delta") {
        const delta = safeGet(event, "delta");
        if (isRecord(delta)) {
          stopReason = readString(delta, "stop_reason") ?? stopReason;
        }
        const usage = safeGet(event, "usage");
        if (isRecord(usage)) {
          // Cumulative: the last message_delta has the final count.
          outputTokens = readNumber(usage, "output_tokens") ?? outputTokens;
          if (readNumber(usage, "input_tokens") !== undefined) {
            inputUsage = { ...inputUsage, ...usage };
          }
        }
      }
    },

    finish(span) {
      if (message !== undefined) {
        recordMessageFields(span, message);
      }
      if (inputUsage !== undefined) {
        recordInputUsage(span, inputUsage);
      }
      if (outputTokens !== undefined) {
        span.setUsage({ outputTokens });
      }
      recordStopReason(span, stopReason);
      if (message === undefined && blocks.size === 0) {
        return;
      }

      const content = [...blocks.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, state]) => {
          if (state.partialJson !== "") {
            try {
              state.block.input = JSON.parse(state.partialJson) as unknown;
            } catch {
              // Cut off mid-stream: keep the raw text rather than nothing.
              state.block.input = state.partialJson;
            }
          }
          return state.block;
        });
      span.setOutput({ role: (message && readString(message, "role")) ?? "assistant", content });
    },
  };
}

const anthropicAdapter: LlmAdapter = {
  provider: "anthropic",

  recordResponse(span, response) {
    if (!isRecord(response)) {
      if (response !== undefined) {
        span.setOutput(response);
      }
      return;
    }
    recordMessageFields(span, response);
    const usage = safeGet(response, "usage");
    if (isRecord(usage)) {
      recordInputUsage(span, usage);
      span.setUsage({ outputTokens: readNumber(usage, "output_tokens") });
    }
    recordStopReason(span, readString(response, "stop_reason"));

    const content = safeGet(response, "content");
    span.setOutput(
      content === undefined ? response : { role: readString(response, "role") ?? "assistant", content },
    );
  },

  createStreamAccumulator: createAccumulator,
};

/**
 * Traces client.messages.create and client.beta.messages.create: each
 * call becomes an "llm" span named "chat <model>", with the request as
 * input, the assistant message as output, and token usage. Streaming
 * responses are traced as they are consumed. The SDK's messages.stream()
 * helper and the beta tool runner call these methods, so they are traced
 * too. Patches the client in place and returns it; wrapping the same
 * client twice has no further effect.
 */
export function wrapAnthropic<T extends AnthropicClientLike>(
  client: T,
  options?: LlmWrapperOptions,
): T {
  patchMethod(resourceAt(client, ["messages"]), "create", anthropicAdapter, options);
  patchMethod(resourceAt(client, ["beta", "messages"]), "create", anthropicAdapter, options);
  return client;
}
