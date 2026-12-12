import { safeGet } from "../serialize";
import type { RecordingSpan } from "../tracer";
import {
  FINISH_REASONS_ATTRIBUTE,
  isRecord,
  readNumber,
  readString,
  RESPONSE_ID_ATTRIBUTE,
  type LlmAdapter,
  type ReportedFailure,
  type StreamAccumulator,
} from "./common";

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
  const usage = safeGet(response, "usage");
  if (isRecord(usage)) {
    span.setUsage({
      inputTokens: readNumber(usage, "input_tokens"),
      outputTokens: readNumber(usage, "output_tokens"),
    });
  }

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
};
