import { MAX_JSON_DEPTH, type JsonObject, type JsonValue } from "../../shared/json";

/**
 * OTLP/HTTP JSON (ExportTraceServiceRequest) to the span wire format of
 * POST /v1/spans, so OTLP spans go through the same validation, limits,
 * idempotency and locks. The mapping is the one migration 002 documents:
 *
 *   traceId, spanId, parentSpanId   the OTLP hex ids, as they are
 *   startTime, endTime              start/endTimeUnixNano, to RFC 3339; stored to the
 *                                   millisecond, as every span is
 *   status                          status.code ERROR (2) -> error; OK, UNSET -> ok
 *   error                           the "exception" event: exception.type,
 *                                   .message, .stacktrace (else status.message)
 *   kind                            gen_ai.operation.name, else the Vercel AI SDK's
 *                                   ai.operationId, else function
 *   model                           gen_ai.request.model, else gen_ai.response.model
 *   provider                        gen_ai.provider.name, else gen_ai.system
 *   inputTokens, outputTokens       gen_ai.usage.input_tokens / output_tokens
 *   input, output                   gen_ai.input/output.messages, tool call arguments/result
 *   attributes                      every other span attribute, plus the resource's service.name
 *
 * No sequence: OTLP has no start order, so these traces cannot be replayed.
 * Anything malformed in a span is passed through for the validator to
 * report; only a body that is not an ExportTraceServiceRequest fails here.
 */

/** A span in the /v1/spans wire format, not yet validated. */
export type WireSpan = Record<string, unknown>;

export type ConvertResult = { ok: true; spans: WireSpan[] } | { ok: false; message: string };

type Attributes = Map<string, JsonValue>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Thrown by anyValue for a value nested deeper than MAX_JSON_DEPTH, before the stack can overflow. */
class NestedTooDeepError extends Error {}

/**
 * An OTLP AnyValue as JSON. 64-bit integers stay strings when a number would
 * lose digits. `depth` counts the arrays and objects around the value.
 */
export function anyValue(value: unknown, depth = 0): JsonValue {
  if (!isRecord(value)) {
    return null;
  }
  if (typeof value.stringValue === "string") {
    return value.stringValue;
  }
  if (typeof value.boolValue === "boolean") {
    return value.boolValue;
  }
  if (typeof value.intValue === "number") {
    return value.intValue;
  }
  if (typeof value.intValue === "string" && /^-?\d+$/.test(value.intValue)) {
    const number = Number(value.intValue);
    return Number.isSafeInteger(number) ? number : value.intValue;
  }
  if (typeof value.doubleValue === "number") {
    return value.doubleValue;
  }
  if (typeof value.doubleValue === "string") {
    // "NaN", "Infinity": not JSON numbers.
    return value.doubleValue;
  }
  if ((isRecord(value.arrayValue) || isRecord(value.kvlistValue)) && depth >= MAX_JSON_DEPTH) {
    throw new NestedTooDeepError();
  }
  if (isRecord(value.arrayValue)) {
    const values = value.arrayValue.values;
    return Array.isArray(values) ? values.map((item) => anyValue(item, depth + 1)) : [];
  }
  if (isRecord(value.kvlistValue)) {
    return Object.fromEntries(readAttributes(value.kvlistValue.values, depth + 1));
  }
  if (typeof value.bytesValue === "string") {
    return value.bytesValue;
  }
  return null;
}

/** OTLP KeyValue[] as a map; later keys win, as in the SDKs. */
function readAttributes(list: unknown, depth = 0): Attributes {
  const attributes: Attributes = new Map();
  if (!Array.isArray(list)) {
    return attributes;
  }
  for (const entry of list) {
    if (isRecord(entry) && typeof entry.key === "string") {
      attributes.set(entry.key, anyValue(entry.value, depth));
    }
  }
  return attributes;
}

/** Nanoseconds since the epoch (a decimal string, or a number) as RFC 3339 with microseconds. */
export function nanosToTimestamp(value: unknown): string | undefined {
  let nanos: bigint;
  if (typeof value === "string" && /^\d+$/.test(value)) {
    nanos = BigInt(value);
  } else if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    nanos = BigInt(Math.trunc(value));
  } else {
    return undefined;
  }
  if (nanos === 0n) {
    return undefined;
  }
  const millis = Number(nanos / 1_000_000n);
  const date = new Date(millis);
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }
  const micros = String((nanos / 1_000n) % 1_000n).padStart(3, "0");
  return date.toISOString().replace(/Z$/, `${micros}Z`);
}

/** An OTLP id: hex as it came, lowercased; empty means none. */
function hexId(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  return value === "" ? undefined : value.toLowerCase();
}

/** A JSON text attribute (messages, tool arguments) as the JSON it holds, else as it is. */
function payload(value: JsonValue): JsonValue {
  if (typeof value === "string" && /^\s*[[{]/.test(value)) {
    try {
      return JSON.parse(value) as JsonValue;
    } catch {
      return value;
    }
  }
  return value;
}

/** Removes and returns the first of `keys` that is set, as text. */
function takeText(attributes: Attributes, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = attributes.get(key);
    if (typeof value === "string" && value !== "") {
      attributes.delete(key);
      return value;
    }
  }
  return undefined;
}

/** Removes and returns the first of `keys` that is a whole number of tokens. */
function takeCount(attributes: Attributes, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = attributes.get(key);
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
      attributes.delete(key);
      return value;
    }
  }
  return undefined;
}

/** Removes and returns the first of `keys` that is set, as a payload. */
function takePayload(attributes: Attributes, ...keys: string[]): JsonValue | undefined {
  for (const key of keys) {
    if (attributes.has(key)) {
      const value = attributes.get(key) ?? null;
      attributes.delete(key);
      return payload(value);
    }
  }
  return undefined;
}

const LLM_OPERATIONS = new Set(["chat", "text_completion", "generate_content"]);
const AGENT_OPERATIONS = new Set(["invoke_agent", "create_agent"]);
const AI_SDK_CALLS = new Set(["ai.generateText", "ai.streamText", "ai.generateObject", "ai.streamObject"]);

type SpanKind = "agent" | "llm" | "tool" | "retrieval" | "function";

/** gen_ai.operation.name, else the Vercel AI SDK's ai.operationId, else function. */
export function spanKind(attributes: Attributes): SpanKind {
  const operation = attributes.get("gen_ai.operation.name");
  if (typeof operation === "string") {
    if (LLM_OPERATIONS.has(operation)) return "llm";
    if (operation === "execute_tool") return "tool";
    if (AGENT_OPERATIONS.has(operation)) return "agent";
    if (operation === "embeddings") return "retrieval";
    return "function";
  }
  const aiOperation = attributes.get("ai.operationId");
  if (typeof aiOperation === "string") {
    if (aiOperation.endsWith(".doGenerate") || aiOperation.endsWith(".doStream")) return "llm";
    if (aiOperation === "ai.toolCall") return "tool";
    if (aiOperation.endsWith(".doEmbed")) return "retrieval";
    if (AI_SDK_CALLS.has(aiOperation)) return "agent";
  }
  return "function";
}

function isErrorStatus(status: unknown): boolean {
  if (!isRecord(status)) {
    return false;
  }
  return status.code === 2 || status.code === "2" || status.code === "STATUS_CODE_ERROR";
}

/** The span's error: its "exception" event, else the status message. */
function spanError(span: Record<string, unknown>, failed: boolean): JsonObject | undefined {
  const events = Array.isArray(span.events) ? span.events : [];
  const exception = events.find((event) => isRecord(event) && event.name === "exception");
  if (isRecord(exception)) {
    const attributes = readAttributes(exception.attributes);
    const type = attributes.get("exception.type");
    const message = attributes.get("exception.message");
    const stack = attributes.get("exception.stacktrace");
    if (typeof type === "string" || typeof message === "string") {
      return {
        ...(typeof type === "string" && type !== "" ? { type } : {}),
        message: typeof message === "string" ? message : "",
        ...(typeof stack === "string" ? { stack } : {}),
      };
    }
  }
  const statusMessage = isRecord(span.status) ? span.status.message : undefined;
  if (failed && typeof statusMessage === "string" && statusMessage !== "") {
    return { message: statusMessage };
  }
  return undefined;
}

function convertSpan(span: unknown, serviceName: JsonValue | undefined): WireSpan {
  if (!isRecord(span)) {
    // Passed on as it is: the validator says what is wrong with it.
    return { otlpSpan: span ?? null };
  }
  const attributes = readAttributes(span.attributes);
  const kind = spanKind(attributes);
  const failed = isErrorStatus(span.status);

  const wire: WireSpan = {
    traceId: hexId(span.traceId),
    spanId: hexId(span.spanId),
    name: span.name,
    kind,
    status: failed ? "error" : "ok",
    startTime: nanosToTimestamp(span.startTimeUnixNano),
    endTime: nanosToTimestamp(span.endTimeUnixNano),
  };
  const parentSpanId = hexId(span.parentSpanId);
  if (parentSpanId !== undefined) {
    wire.parentSpanId = parentSpanId;
  }
  const error = spanError(span, failed);
  if (error !== undefined) {
    wire.error = error;
  }

  const model = takeText(attributes, "gen_ai.request.model", "gen_ai.response.model", "ai.model.id");
  if (model !== undefined) wire.model = model;
  const provider = takeText(attributes, "gen_ai.provider.name", "gen_ai.system", "ai.model.provider");
  if (provider !== undefined) wire.provider = provider;
  const inputTokens = takeCount(attributes, "gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens", "ai.usage.promptTokens", "ai.usage.inputTokens");
  if (inputTokens !== undefined) wire.inputTokens = inputTokens;
  const outputTokens = takeCount(attributes, "gen_ai.usage.output_tokens", "gen_ai.usage.completion_tokens", "ai.usage.completionTokens", "ai.usage.outputTokens");
  if (outputTokens !== undefined) wire.outputTokens = outputTokens;

  const input =
    kind === "tool"
      ? takePayload(attributes, "gen_ai.tool.call.arguments", "ai.toolCall.args", "ai.toolCall.input")
      : takePayload(attributes, "gen_ai.input.messages", "ai.prompt.messages", "ai.prompt", "ai.values");
  if (input !== undefined) wire.input = input;
  const output =
    kind === "tool"
      ? takePayload(attributes, "gen_ai.tool.call.result", "ai.toolCall.result", "ai.toolCall.output")
      : takePayload(attributes, "gen_ai.output.messages", "ai.response.object", "ai.response.text", "ai.response.toolCalls", "ai.embeddings");
  if (output !== undefined) wire.output = output;

  if (serviceName !== undefined && !attributes.has("service.name")) {
    attributes.set("service.name", serviceName);
  }
  if (attributes.size > 0) {
    wire.attributes = Object.fromEntries(attributes);
  }
  return wire;
}

/** Every span of an ExportTraceServiceRequest, in the /v1/spans wire format. */
export function convertExportRequest(body: unknown): ConvertResult {
  try {
    return convertRequest(body);
  } catch (error) {
    if (error instanceof NestedTooDeepError) {
      return { ok: false, message: `An attribute value is nested more than ${MAX_JSON_DEPTH} levels deep` };
    }
    throw error;
  }
}

function convertRequest(body: unknown): ConvertResult {
  if (!isRecord(body) || (body.resourceSpans !== undefined && !Array.isArray(body.resourceSpans))) {
    return {
      ok: false,
      message: 'The body must be an OTLP ExportTraceServiceRequest in JSON: an object with a "resourceSpans" array',
    };
  }
  const spans: WireSpan[] = [];
  const resourceSpansList: unknown[] = Array.isArray(body.resourceSpans) ? body.resourceSpans : [];
  for (const [r, resourceSpans] of resourceSpansList.entries()) {
    if (!isRecord(resourceSpans)) {
      return { ok: false, message: `resourceSpans[${r}] must be an object` };
    }
    const resource = isRecord(resourceSpans.resource) ? readAttributes(resourceSpans.resource.attributes) : new Map<string, JsonValue>();
    const serviceName = resource.get("service.name");
    const scopes = resourceSpans.scopeSpans ?? [];
    if (!Array.isArray(scopes)) {
      return { ok: false, message: `resourceSpans[${r}].scopeSpans must be an array` };
    }
    for (const [s, scopeSpans] of scopes.entries()) {
      const list = isRecord(scopeSpans) ? (scopeSpans.spans ?? []) : undefined;
      if (!Array.isArray(list)) {
        return { ok: false, message: `resourceSpans[${r}].scopeSpans[${s}].spans must be an array` };
      }
      for (const span of list) {
        spans.push(convertSpan(span, serviceName));
      }
    }
  }
  return { ok: true, spans };
}
