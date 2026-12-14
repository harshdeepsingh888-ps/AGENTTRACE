import { safeGet } from "../serialize";
import type { RecordingSpan } from "../tracer";
import {
  asArray,
  FINISH_REASONS_ATTRIBUTE,
  isRecord,
  readString,
  recordOpenAIUsage,
  recordServiceTier,
  replayCachedDetails,
  replayServiceTier,
  RESPONSE_ID_ATTRIBUTE,
  type LlmAdapter,
  type ReportedFailure,
  type StreamAccumulator,
} from "./common";
import {
  createdSeconds,
  recordedFinishReasons,
  recordedId,
  recordedModel,
  type RecordedLlmCall,
} from "./replay";

/** Stream events that carry the finished response. */
const FINAL_EVENTS = new Set(["response.completed", "response.incomplete", "response.failed"]);
/** Stream events that carry the response as it starts. */
const START_EVENTS = new Set(["response.created", "response.in_progress"]);

/** The failure a response with status "failed" reports, as an Error. */
function responseFailure(response: Record<string, unknown>): Error {
  const details = safeGet(response, "error");
  const message = isRecord(details) ? readString(details, "message") : undefined;
  const code = isRecord(details) ? readString(details, "code") : undefined;
  const failure = new Error(message ?? "The response failed");
  failure.name = code ?? "ResponseFailed";
  return failure;
}

function recordIdentity(span: RecordingSpan, response: Record<string, unknown>): void {
  span.setModel(readString(response, "model"));
  const id = readString(response, "id");
  if (id !== undefined) {
    span.setSdkAttribute(RESPONSE_ID_ATTRIBUTE, id);
  }
}

/**
 * Records a Response object: its output items, model and usage. A
 * response that failed ends the span with status error.
 */
function recordResponseObject(span: RecordingSpan, response: Record<string, unknown>): ReportedFailure {
  recordIdentity(span, response);
  recordOpenAIUsage(span, safeGet(response, "usage"), {
    input: "input_tokens",
    output: "output_tokens",
    details: "input_tokens_details",
  });
  recordServiceTier(span, readString(response, "service_tier"));

  const status = readString(response, "status");
  const incomplete = safeGet(response, "incomplete_details");
  const reason = (isRecord(incomplete) ? readString(incomplete, "reason") : undefined) ?? status;
  if (reason !== undefined) {
    span.setSdkAttribute(FINISH_REASONS_ATTRIBUTE, [reason]);
  }

  const output = safeGet(response, "output");
  span.setOutput(output === undefined ? response : output);
  return status === "failed" ? responseFailure(response) : undefined;
}

/**
 * Collects a Responses API stream. The final event (response.completed,
 * .incomplete or .failed) carries the whole response, so it is recorded
 * as is; a stream abandoned before it gets the output_text deltas
 * received so far.
 */
function createAccumulator(): StreamAccumulator {
  let started: Record<string, unknown> | undefined;
  let final: Record<string, unknown> | undefined;
  let text = "";
  let sawText = false;

  return {
    add(event) {
      if (!isRecord(event)) {
        return;
      }
      const type = readString(event, "type") ?? "";
      if (FINAL_EVENTS.has(type) || START_EVENTS.has(type)) {
        const response = safeGet(event, "response");
        if (isRecord(response)) {
          if (FINAL_EVENTS.has(type)) {
            final = response;
          } else {
            started = response;
          }
        }
      } else if (type === "response.output_text.delta") {
        const delta = readString(event, "delta");
        if (delta !== undefined) {
          text += delta;
          sawText = true;
        }
      }
    },

    finish(span) {
      if (final !== undefined) {
        return recordResponseObject(span, final);
      }
      if (started !== undefined) {
        recordIdentity(span, started);
      }
      if (sawText) {
        span.setOutput(text);
      }
      return undefined;
    },
  };
}

/** The text of a response's output_text parts, as the client's output_text is. */
function outputText(items: readonly unknown[]): string {
  const texts: string[] = [];
  for (const item of items) {
    if (!isRecord(item) || readString(item, "type") !== "message") {
      continue;
    }
    for (const part of asArray(safeGet(item, "content"))) {
      if (isRecord(part) && readString(part, "type") === "output_text") {
        texts.push(readString(part, "text") ?? "");
      }
    }
  }
  return texts.join("");
}

/** A recording of a whole response (one without output) is served as it is. */
function isWholeResponse(output: unknown): output is Record<string, unknown> {
  return isRecord(output) && readString(output, "object") === "response";
}

/** The response as the API sends it, rebuilt from a recorded call: no output_text. */
function wireResponse(call: RecordedLlmCall, params: Record<string, unknown> | undefined): Record<string, unknown> {
  if (isWholeResponse(call.output)) {
    return call.output;
  }
  // The finish reason recorded is the incomplete reason, else the status.
  const reason = recordedFinishReasons(call)[0];
  const incomplete = reason !== undefined && reason !== "completed";
  const input = call.usage.inputTokens ?? 0;
  const output = call.usage.outputTokens ?? 0;
  const usage: Record<string, unknown> = { input_tokens: input, output_tokens: output, total_tokens: input + output };
  const details = replayCachedDetails(call);
  if (details !== undefined) {
    usage.input_tokens_details = details;
  }
  return {
    id: recordedId(call, "resp_replay_"),
    object: "response",
    created_at: createdSeconds(call),
    status: incomplete ? "incomplete" : "completed",
    model: recordedModel(call, params),
    output: Array.isArray(call.output) ? call.output : [],
    usage,
    error: null,
    incomplete_details: incomplete ? { reason } : null,
    ...replayServiceTier(call),
  };
}

function replayResponse(call: RecordedLlmCall, params: Record<string, unknown> | undefined): unknown {
  const response = wireResponse(call, params);
  return { ...response, output_text: outputText(asArray(safeGet(response, "output"))) };
}

/**
 * The events of a recorded streamed response, in the order the API sends
 * them, so the client's responses.stream() helper accepts them:
 * response.created, then per output item its added, part and delta, done
 * events, then response.completed (or .incomplete) with the whole response.
 */
function replayEvents(call: RecordedLlmCall, params: Record<string, unknown> | undefined): unknown[] {
  const response = wireResponse(call, params);
  const events: unknown[] = [];
  const emit = (type: string, fields: Record<string, unknown>) =>
    events.push({ type, sequence_number: events.length, ...fields });

  emit("response.created", {
    response: { ...response, status: "in_progress", output: [], usage: null, incomplete_details: null },
  });
  asArray(safeGet(response, "output")).forEach((item, outputIndex) => {
    if (!isRecord(item)) {
      return;
    }
    const type = readString(item, "type");
    const itemId = readString(item, "id");
    if (type === "message") {
      emit("response.output_item.added", {
        output_index: outputIndex,
        item: { ...item, status: "in_progress", content: [] },
      });
      asArray(safeGet(item, "content")).forEach((part, contentIndex) => {
        const where = { item_id: itemId, output_index: outputIndex, content_index: contentIndex };
        const partType = isRecord(part) ? readString(part, "type") : undefined;
        if (isRecord(part) && partType === "output_text") {
          const text = readString(part, "text") ?? "";
          emit("response.content_part.added", { ...where, part: { ...part, text: "", annotations: [] } });
          emit("response.output_text.delta", { ...where, delta: text, logprobs: [] });
          emit("response.output_text.done", { ...where, text, logprobs: [] });
        } else if (isRecord(part) && partType === "refusal") {
          const refusal = readString(part, "refusal") ?? "";
          emit("response.content_part.added", { ...where, part: { ...part, refusal: "" } });
          emit("response.refusal.delta", { ...where, delta: refusal });
          emit("response.refusal.done", { ...where, refusal });
        } else {
          emit("response.content_part.added", { ...where, part });
        }
        emit("response.content_part.done", { ...where, part });
      });
    } else if (type === "function_call") {
      const args = readString(item, "arguments") ?? "";
      emit("response.output_item.added", {
        output_index: outputIndex,
        item: { ...item, status: "in_progress", arguments: "" },
      });
      emit("response.function_call_arguments.delta", { item_id: itemId, output_index: outputIndex, delta: args });
      emit("response.function_call_arguments.done", { item_id: itemId, output_index: outputIndex, arguments: args });
    } else {
      emit("response.output_item.added", { output_index: outputIndex, item });
    }
    emit("response.output_item.done", { output_index: outputIndex, item });
  });
  emit(readString(response, "status") === "incomplete" ? "response.incomplete" : "response.completed", { response });
  return events;
}

/** client.responses.create: OpenAI's Responses API. */
export const openAIResponsesAdapter: LlmAdapter = {
  provider: "openai",

  recordResponse(span, response) {
    if (!isRecord(response)) {
      if (response !== undefined) {
        span.setOutput(response);
      }
      return undefined;
    }
    return recordResponseObject(span, response);
  },

  createStreamAccumulator: createAccumulator,
  replayResponse,
  replayEvents,
};
