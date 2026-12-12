import type { JsonObject, JsonValue } from "../api/types";

/**
 * Turns an llm span's input or output into a chat transcript, for the
 * shapes the SDK records (packages/sdk/README.md):
 *
 * - OpenAI Chat Completions: input `{ model, messages, tools? }` (or a bare
 *   messages array); output the assistant message, or an array of them
 *   when n > 1. Messages may carry `tool_calls`; tool results are
 *   `role: "tool"` messages.
 * - Anthropic Messages: input `{ model, system?, messages }`; output
 *   `{ role, content }`. Content is a string or blocks: text, tool_use,
 *   tool_result, thinking.
 * - OpenAI Responses: input `{ model, input, instructions? }` where input is
 *   a string or items; output the response's output items (message,
 *   function_call, reasoning). A stream abandoned early records the text
 *   received so far as a plain string.
 *
 * Anything else returns null, and the viewer falls back to the JSON tree.
 * The result holds text only: nothing here is ever rendered as HTML.
 */

export type TranscriptFormat = "openai-chat" | "anthropic" | "openai-responses" | "text";

export type TranscriptPart =
  | { type: "text"; text: string }
  | { type: "refusal"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_call"; id: string | null; name: string; arguments: JsonValue }
  | { type: "tool_result"; toolCallId: string | null; isError: boolean; parts: TranscriptPart[] }
  | { type: "image" }
  | { type: "other"; label: string; value: JsonValue };

export interface TranscriptMessage {
  role: string;
  /** For tool results: which call this answers. */
  toolCallId: string | null;
  parts: TranscriptPart[];
}

export interface Transcript {
  format: TranscriptFormat;
  messages: TranscriptMessage[];
}

function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOrNull(value: JsonValue | undefined): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * Tool-call arguments arrive as a JSON string (OpenAI) or an object
 * (Anthropic). Parsed when possible so they can be shown formatted; a
 * string that is not JSON (the model's output can be malformed) is kept.
 */
export function parseArguments(value: JsonValue | undefined): JsonValue {
  if (typeof value !== "string") {
    return value ?? null;
  }
  try {
    return JSON.parse(value) as JsonValue;
  } catch {
    return value;
  }
}

/** Raised inside the parser when a value is not a transcript at all. */
class NotATranscript extends Error {}

function fail(): never {
  throw new NotATranscript();
}

const ANTHROPIC_BLOCKS = new Set(["tool_use", "tool_result", "thinking", "redacted_thinking", "server_tool_use"]);
const RESPONSES_ITEMS = new Set([
  "message",
  "function_call",
  "function_call_output",
  "reasoning",
  "web_search_call",
  "file_search_call",
  "computer_call",
  "computer_call_output",
  "image_generation_call",
  "code_interpreter_call",
  "local_shell_call",
  "local_shell_call_output",
  "mcp_call",
  "mcp_list_tools",
  "custom_tool_call",
  "custom_tool_call_output",
]);
const RESPONSES_PARTS = new Set(["input_text", "output_text", "input_image", "input_file", "input_audio"]);

/** One content block of any of the three providers. */
function parseBlock(block: JsonValue): TranscriptPart {
  if (typeof block === "string") {
    return { type: "text", text: block };
  }
  if (!isObject(block) || typeof block.type !== "string") {
    return { type: "other", label: "content", value: block };
  }

  switch (block.type) {
    case "text":
    case "input_text":
    case "output_text":
      return typeof block.text === "string"
        ? { type: "text", text: block.text }
        : { type: "other", label: block.type, value: block };
    case "refusal":
      return { type: "refusal", text: stringOrNull(block.refusal) ?? "" };
    case "thinking":
      return { type: "thinking", text: stringOrNull(block.thinking) ?? "" };
    case "redacted_thinking":
      return { type: "thinking", text: "(redacted by the provider)" };
    case "tool_use":
    case "server_tool_use":
      return {
        type: "tool_call",
        id: stringOrNull(block.id),
        name: stringOrNull(block.name) ?? "(unnamed tool)",
        arguments: block.input ?? null,
      };
    case "tool_result": {
      const content = block.content;
      const parts =
        content === undefined || content === null
          ? []
          : Array.isArray(content)
            ? content.map(parseBlock)
            : [parseBlock(content)];
      return {
        type: "tool_result",
        toolCallId: stringOrNull(block.tool_use_id),
        isError: block.is_error === true,
        parts,
      };
    }
    case "image":
    case "image_url":
    case "input_image":
      // Never fetched or displayed: payload URLs are untrusted.
      return { type: "image" };
    default:
      return { type: "other", label: block.type, value: block };
  }
}

function parseContent(content: JsonValue | undefined): TranscriptPart[] {
  if (content === undefined || content === null) {
    return [];
  }
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  if (Array.isArray(content)) {
    return content.map(parseBlock);
  }
  return fail();
}

/** OpenAI `tool_calls` / legacy `function_call` on an assistant message. */
function parseToolCalls(message: JsonObject): TranscriptPart[] {
  const parts: TranscriptPart[] = [];
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      if (!isObject(call)) {
        parts.push({ type: "other", label: "tool_call", value: call });
        continue;
      }
      const fn = isObject(call.function) ? call.function : call;
      parts.push({
        type: "tool_call",
        id: stringOrNull(call.id),
        name: stringOrNull(fn.name) ?? stringOrNull(call.type) ?? "(unnamed tool)",
        arguments: parseArguments(fn.arguments ?? call.input),
      });
    }
  }
  if (isObject(message.function_call)) {
    parts.push({
      type: "tool_call",
      id: null,
      name: stringOrNull(message.function_call.name) ?? "(unnamed function)",
      arguments: parseArguments(message.function_call.arguments),
    });
  }
  return parts;
}

/** A chat message of either chat API: `{ role, content, ... }`. */
function parseMessage(value: JsonValue): TranscriptMessage {
  if (!isObject(value) || typeof value.role !== "string") {
    return fail();
  }
  const parts = parseContent(value.content);
  if (typeof value.refusal === "string" && value.refusal !== "") {
    parts.push({ type: "refusal", text: value.refusal });
  }
  parts.push(...parseToolCalls(value));
  return { role: value.role, toolCallId: stringOrNull(value.tool_call_id), parts };
}

/** One item of a Responses input or output. */
function parseResponsesItem(value: JsonValue): TranscriptMessage {
  if (!isObject(value)) {
    return fail();
  }
  if (typeof value.role === "string") {
    return parseMessage(value);
  }
  switch (value.type) {
    case "function_call":
    case "custom_tool_call":
      return {
        role: "assistant",
        toolCallId: null,
        parts: [
          {
            type: "tool_call",
            id: stringOrNull(value.call_id),
            name: stringOrNull(value.name) ?? "(unnamed function)",
            arguments: parseArguments(value.arguments ?? value.input),
          },
        ],
      };
    case "function_call_output":
    case "custom_tool_call_output": {
      const output = value.output;
      return {
        role: "tool",
        toolCallId: stringOrNull(value.call_id),
        parts: Array.isArray(output) ? output.map(parseBlock) : [parseBlock(output ?? null)],
      };
    }
    case "reasoning": {
      const summary = Array.isArray(value.summary)
        ? value.summary
            .map((entry) => (isObject(entry) ? stringOrNull(entry.text) : null))
            .filter((text): text is string => text !== null)
        : [];
      return {
        role: "assistant",
        toolCallId: null,
        parts: [{ type: "thinking", text: summary.length > 0 ? summary.join("\n\n") : "(reasoning, no summary)" }],
      };
    }
    default:
      if (typeof value.type === "string" && RESPONSES_ITEMS.has(value.type)) {
        return { role: value.type, toolCallId: null, parts: [{ type: "other", label: value.type, value }] };
      }
      return fail();
  }
}

function hasBlockTypes(messages: readonly JsonValue[], types: ReadonlySet<string>): boolean {
  return messages.some(
    (message) =>
      isObject(message) &&
      Array.isArray(message.content) &&
      message.content.some((block) => isObject(block) && typeof block.type === "string" && types.has(block.type)),
  );
}

function isResponsesItemList(items: readonly JsonValue[]): boolean {
  return items.some(
    (item) =>
      isObject(item) &&
      ((typeof item.type === "string" && RESPONSES_ITEMS.has(item.type)) ||
        hasBlockTypes([item], RESPONSES_PARTS)),
  );
}

function chatFormat(messages: readonly JsonValue[], hasSystemField: boolean): TranscriptFormat {
  return hasSystemField || hasBlockTypes(messages, ANTHROPIC_BLOCKS) ? "anthropic" : "openai-chat";
}

function systemMessage(system: JsonValue, role = "system"): TranscriptMessage {
  return { role, toolCallId: null, parts: parseContent(system) };
}

function parse(value: JsonValue | undefined, side: "input" | "output"): Transcript {
  if (typeof value === "string") {
    // A Responses stream abandoned early: the text received so far.
    return side === "output"
      ? { format: "text", messages: [{ role: "assistant", toolCallId: null, parts: [{ type: "text", text: value }] }] }
      : fail();
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return fail();
    }
    if (isResponsesItemList(value)) {
      return { format: "openai-responses", messages: value.map(parseResponsesItem) };
    }
    // A bare messages array, or n > 1 chat completion choices.
    return { format: chatFormat(value, false), messages: value.map(parseMessage) };
  }

  if (!isObject(value)) {
    return fail();
  }

  // Chat Completions or Anthropic request params.
  if (Array.isArray(value.messages)) {
    const messages: TranscriptMessage[] = [];
    if (value.system !== undefined && value.system !== null) {
      messages.push(systemMessage(value.system));
    }
    messages.push(...value.messages.map(parseMessage));
    return { format: chatFormat(value.messages, value.system !== undefined), messages };
  }

  // Responses request params.
  if (typeof value.input === "string" || Array.isArray(value.input)) {
    const messages: TranscriptMessage[] = [];
    if (typeof value.instructions === "string") {
      messages.push(systemMessage(value.instructions, "instructions"));
    }
    if (typeof value.input === "string") {
      messages.push({ role: "user", toolCallId: null, parts: [{ type: "text", text: value.input }] });
    } else {
      messages.push(...value.input.map(parseResponsesItem));
    }
    return { format: "openai-responses", messages };
  }

  // One message: a Chat Completions or Anthropic response.
  if (typeof value.role === "string") {
    const message = parseMessage(value);
    const format =
      Array.isArray(value.content) && hasBlockTypes([value], new Set([...ANTHROPIC_BLOCKS, "text"]))
        ? "anthropic"
        : "openai-chat";
    return { format, messages: [message] };
  }

  return fail();
}

export function parseTranscript(
  value: JsonValue | undefined,
  side: "input" | "output",
): Transcript | null {
  try {
    const transcript = parse(value, side);
    return transcript.messages.length > 0 ? transcript : null;
  } catch (error) {
    if (error instanceof NotATranscript) {
      return null;
    }
    throw error;
  }
}

export const FORMAT_LABELS: Record<TranscriptFormat, string> = {
  "openai-chat": "Chat messages",
  anthropic: "Anthropic messages",
  "openai-responses": "OpenAI Responses",
  text: "Text",
};
