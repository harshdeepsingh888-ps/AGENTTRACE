import { canonicalJson } from "../canonical";
import { safeGet, toJsonValue } from "../serialize";
import type { RecordingSpan } from "../tracer";
import {
  asArray,
  CACHE_CREATION_1H_TOKENS_ATTRIBUTE,
  CACHE_CREATION_5M_TOKENS_ATTRIBUTE,
  CACHE_CREATION_TOKENS_ATTRIBUTE,
  CACHE_READ_TOKENS_ATTRIBUTE,
  FINISH_REASONS_ATTRIBUTE,
  isRecord,
  patchMethod,
  readNumber,
  readString,
  resourceAt,
  RESPONSE_ID_ATTRIBUTE,
  SERVICE_TIER_ATTRIBUTE,
  SPEED_ATTRIBUTE,
  type LlmAdapter,
  type LlmWrapperOptions,
  type StreamAccumulator,
} from "./common";
import {
  recordedFinishReasons,
  recordedId,
  recordedModel,
  recordedNumber,
  recordedString,
  type RecordedLlmCall,
} from "./replay";

/** The part of an Anthropic client this wraps; @anthropic-ai/sdk is not needed. */
export interface AnthropicClientLike {
  messages: { create: (...args: never[]) => unknown };
  /** The beta Messages API, traced too when the client has it. */
  beta?: { messages?: { create: (...args: never[]) => unknown } };
}
/**
 * Reserved key on a recorded tool_use (server_tool_use, mcp_tool_use)
 * block of a streamed message: the input JSON text exactly as the model
 * streamed it, its input_json_delta pieces joined. `input` holds the
 * parsed value, which has lost the text's spacing, number forms (1.0)
 * and key order. A replayed stream sends this text again, so code that
 * keeps the streamed text gets the same bytes. Never handed to user code.
 */
export const TOOL_INPUT_JSON_KEY = "agenttrace.input_json";

const CACHE_READ_TOKENS = CACHE_READ_TOKENS_ATTRIBUTE;
const CACHE_CREATION_TOKENS = CACHE_CREATION_TOKENS_ATTRIBUTE;
/** usage.cache_creation keys, and the attributes they are recorded as. */
const CACHE_CREATION_SPLIT: ReadonlyArray<readonly [string, string]> = [
  ["ephemeral_5m_input_tokens", CACHE_CREATION_5M_TOKENS_ATTRIBUTE],
  ["ephemeral_1h_input_tokens", CACHE_CREATION_1H_TOKENS_ATTRIBUTE],
];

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
  // The cache write split by how long the entries are kept: each part only when reported, 0 included.
  const split = safeGet(usage, "cache_creation");
  if (isRecord(split)) {
    for (const [key, attribute] of CACHE_CREATION_SPLIT) {
      const tokens = readNumber(split, key);
      if (tokens !== undefined) {
        span.setSdkAttribute(attribute, tokens);
      }
    }
  }
  const tier = readString(usage, "service_tier");
  if (tier !== undefined) {
    span.setSdkAttribute(SERVICE_TIER_ATTRIBUTE, tier);
  }
  const speed = readString(usage, "speed");
  if (speed !== undefined) {
    span.setSdkAttribute(SPEED_ATTRIBUTE, speed);
  }
}

/**
 * The fields of a message_delta's usage that it reports: a field it omits,
 * or sends as null, keeps the value an earlier event gave it.
 */
function reportedFields(usage: Record<string, unknown>): Record<string, unknown> {
  const reported: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(usage)) {
    if (value !== null && value !== undefined) {
      reported[key] = value;
    }
  }
  return reported;
}

/**
 * A message_delta's usage merged over the usage so far: what it reports
 * replaces, what it omits or sends as null is kept. cache_creation is
 * merged the same way one level down, so a delta that reports only one
 * of its TTL parts keeps the other.
 */
function mergeUsage(
  earlier: Record<string, unknown> | undefined,
  delta: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...earlier, ...reportedFields(delta) };
  const earlierSplit = earlier === undefined ? undefined : safeGet(earlier, "cache_creation");
  const deltaSplit = safeGet(delta, "cache_creation");
  if (isRecord(earlierSplit) && isRecord(deltaSplit)) {
    merged.cache_creation = { ...earlierSplit, ...reportedFields(deltaSplit) };
  }
  return merged;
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
  /** input_json_delta pieces of a tool_use block: kept as text, and parsed at the end. */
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
          inputUsage = mergeUsage(inputUsage, usage);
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
            state.block[TOOL_INPUT_JSON_KEY] = state.partialJson;
          }
          return state.block;
        });
      span.setOutput({ role: (message && readString(message, "role")) ?? "assistant", content });
    },
  };
}

/** Usage as the API reports it: the recorded inputTokens include the cache parts. */
function replayUsage(call: RecordedLlmCall): Record<string, unknown> {
  const cacheRead = recordedNumber(call, CACHE_READ_TOKENS);
  const cacheCreation = recordedNumber(call, CACHE_CREATION_TOKENS);
  const usage: Record<string, unknown> = {
    input_tokens: Math.max(0, (call.usage.inputTokens ?? 0) - (cacheRead ?? 0) - (cacheCreation ?? 0)),
    output_tokens: call.usage.outputTokens ?? 0,
  };
  if (cacheCreation !== undefined) {
    usage.cache_creation_input_tokens = cacheCreation;
  }
  if (cacheRead !== undefined) {
    usage.cache_read_input_tokens = cacheRead;
  }
  const split: Record<string, number> = {};
  for (const [key, attribute] of CACHE_CREATION_SPLIT) {
    const tokens = recordedNumber(call, attribute);
    if (tokens !== undefined) {
      split[key] = tokens;
    }
  }
  if (Object.keys(split).length > 0) {
    usage.cache_creation = split;
  }
  const tier = recordedString(call, SERVICE_TIER_ATTRIBUTE);
  if (tier !== undefined) {
    usage.service_tier = tier;
  }
  const speed = recordedString(call, SPEED_ATTRIBUTE);
  if (speed !== undefined) {
    usage.speed = speed;
  }
  return usage;
}

/** A recorded content block as the API sent it: without the SDK's reserved key. */
function apiBlock(block: unknown): unknown {
  if (!isRecord(block) || !Object.prototype.hasOwnProperty.call(block, TOOL_INPUT_JSON_KEY)) {
    return block;
  }
  const copy = { ...block };
  delete copy[TOOL_INPUT_JSON_KEY];
  return copy;
}

/**
 * The input JSON text a recorded tool block streamed, if it has one that
 * says what its recorded input says. A recording from before the text was
 * kept, or one whose text and input disagree, has none: the replay then
 * writes the input out with JSON.stringify.
 */
function streamedInputJson(recordedBlock: unknown, input: unknown): string | undefined {
  if (!isRecord(recordedBlock)) {
    return undefined;
  }
  const text = safeGet(recordedBlock, TOOL_INPUT_JSON_KEY);
  if (typeof text !== "string") {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    // Cut off mid-stream: the recorded input is that same text.
    return text === input ? text : undefined;
  }
  // Compared as the recording stored them (NUL and lone surrogates replaced).
  const fromText = toJsonValue(parsed);
  const recorded = toJsonValue(input);
  if (fromText === undefined || recorded === undefined) {
    return undefined;
  }
  return canonicalJson(fromText) === canonicalJson(recorded) ? text : undefined;
}

/** A recording of a whole message (one without content) is served as it is. */
function isWholeMessage(output: unknown): boolean {
  return isRecord(output) && readString(output, "type") === "message";
}

/** A Message rebuilt from a recorded call. */
function replayMessage(call: RecordedLlmCall, params: Record<string, unknown> | undefined): Record<string, unknown> {
  if (isWholeMessage(call.output) && isRecord(call.output)) {
    return call.output;
  }
  const recorded = isRecord(call.output) ? call.output : {};
  return {
    id: recordedId(call, "msg_replay_"),
    type: "message",
    role: readString(recorded, "role") ?? "assistant",
    content: asArray(safeGet(recorded, "content")).map(apiBlock),
    model: recordedModel(call, params),
    stop_reason: recordedFinishReasons(call)[0] ?? null,
    stop_sequence: null,
    usage: replayUsage(call),
  };
}

/** Block types whose input streams as input_json_delta. */
const TOOL_INPUT_BLOCKS = new Set(["tool_use", "server_tool_use", "mcp_tool_use"]);

/**
 * The events of a recorded streamed message: message_start, then per
 * content block its start, one delta per field (text, input JSON,
 * thinking, signature) and stop, then message_delta and message_stop.
 * A tool block's input JSON is the text the model streamed, when the
 * recording kept it.
 */
function replayEvents(call: RecordedLlmCall, params: Record<string, unknown> | undefined): unknown[] {
  const message = replayMessage(call, params);
  const recordedBlocks = isRecord(call.output) ? asArray(safeGet(call.output, "content")) : [];
  const usage = safeGet(message, "usage");
  const events: unknown[] = [
    {
      type: "message_start",
      message: {
        ...message,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { ...(isRecord(usage) ? usage : {}), output_tokens: 0 },
      },
    },
  ];
  asArray(safeGet(message, "content")).forEach((block, index) => {
    if (!isRecord(block)) {
      return;
    }
    const type = readString(block, "type") ?? "";
    const delta = (fields: Record<string, unknown>) => events.push({ type: "content_block_delta", index, delta: fields });
    if (type === "text") {
      events.push({ type: "content_block_start", index, content_block: { ...block, text: "" } });
      delta({ type: "text_delta", text: readString(block, "text") ?? "" });
    } else if (type === "thinking") {
      const start: Record<string, unknown> = { ...block, thinking: "" };
      const signature = readString(block, "signature");
      if (signature !== undefined) {
        start.signature = "";
      }
      events.push({ type: "content_block_start", index, content_block: start });
      delta({ type: "thinking_delta", thinking: readString(block, "thinking") ?? "" });
      if (signature !== undefined) {
        delta({ type: "signature_delta", signature });
      }
    } else if (TOOL_INPUT_BLOCKS.has(type) && Object.prototype.hasOwnProperty.call(block, "input")) {
      const input = safeGet(block, "input");
      events.push({ type: "content_block_start", index, content_block: { ...block, input: {} } });
      delta({
        type: "input_json_delta",
        partial_json: streamedInputJson(recordedBlocks[index], input) ?? JSON.stringify(input) ?? "",
      });
    } else {
      events.push({ type: "content_block_start", index, content_block: block });
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push(
    {
      type: "message_delta",
      delta: { stop_reason: safeGet(message, "stop_reason") ?? null, stop_sequence: null },
      usage: { output_tokens: isRecord(usage) ? (readNumber(usage, "output_tokens") ?? 0) : 0 },
    },
    { type: "message_stop" },
  );
  return events;
}

export const anthropicAdapter: LlmAdapter = {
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
  replayResponse: replayMessage,
  replayEvents,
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
