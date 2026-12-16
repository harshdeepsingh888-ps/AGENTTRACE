import { MAX_JSON_DEPTH, type JsonObject, type JsonValue } from "../../shared/json";
import { CACHE_CREATION_ATTRIBUTE, CACHE_READ_ATTRIBUTE, SERVICE_TIER_ATTRIBUTE } from "../pricing/estimate";

/**
 * OTLP/HTTP (an ExportTraceServiceRequest in its JSON form, which
 * otlp-protobuf.ts also decodes protobuf to) to the span wire format of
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
 *   inputTokens, outputTokens       gen_ai.usage.input_tokens / output_tokens; the whole
 *                                   prompt, cache parts included (see wholePrompt)
 *   input, output                   gen_ai.input/output.messages, tool call arguments/result
 *   attributes                      every other span attribute, plus the resource's service.name;
 *                                   known other names for the cache counts and the served tier
 *                                   are copied to ours (see ATTRIBUTE_ALIASES)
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

/**
 * An OTLP AnyValue as JSON. 64-bit integers stay strings when a number would
 * lose digits. `depth` counts the arrays and objects around the value.
 *
 * Depth is the validator's to judge, by the rule of /v1/spans: input, output
 * and attributes (the attributes object itself counting as a level) may nest
 * MAX_JSON_DEPTH levels. A value deeper than that fits no field, so it is
 * converted only to MAX_JSON_DEPTH + 1 levels, the last one empty: the
 * recursion stays shallow, and its span is rejected on its own, in
 * partialSuccess.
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
  if (isRecord(value.arrayValue) && depth >= MAX_JSON_DEPTH) {
    return [];
  }
  if (isRecord(value.kvlistValue) && depth >= MAX_JSON_DEPTH) {
    return {};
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

/** The instrumentation scope a span came from: scopeSpans[].scope. */
interface Scope {
  name: string | null;
  version: string | null;
}

/**
 * Other names for attributes cost estimation reads, and the name /v1/spans
 * uses. When the span has no attribute by our name, the first alias it
 * has is copied to it as it is, so a malformed count still gives no
 * estimate; the alias stays on the span. Only names whose input-token
 * convention is known: gen_ai.usage.input_tokens (or the AI SDK's
 * ai.usage.inputTokens) includes the cache parts. See docs/INGESTION_API.md.
 */
const ATTRIBUTE_ALIASES: readonly (readonly [name: string, aliases: readonly string[]])[] = [
  [
    CACHE_CREATION_ATTRIBUTE,
    [
      // The GenAI semantic conventions' new name (semantic-conventions-genai,
      // CHANGELOG), which Anthropic's own spans use.
      "gen_ai.usage.cache_write.input_tokens",
      // AI SDK 6 and later (@ai-sdk/otel LegacyOpenTelemetry).
      "ai.usage.inputTokenDetails.cacheWriteTokens",
    ],
  ],
  [CACHE_READ_ATTRIBUTE, ["ai.usage.inputTokenDetails.cacheReadTokens"]],
  [
    SERVICE_TIER_ATTRIBUTE,
    // The OpenTelemetry semantic conventions registry: "The service tier
    // used for the response", and its deprecated earlier name.
    ["openai.response.service_tier", "gen_ai.openai.response.service_tier"],
  ],
];

function copyAliases(attributes: Attributes): void {
  for (const [name, aliases] of ATTRIBUTE_ALIASES) {
    if (attributes.has(name)) {
      continue;
    }
    const alias = aliases.find((key) => attributes.has(key));
    if (alias !== undefined) {
      attributes.set(name, attributes.get(alias) ?? null);
    }
  }
}

/**
 * OpenLLMetry's Anthropic instrumentation reports Anthropic's own
 * input_tokens, which leave the cache reads and writes out, as
 * gen_ai.usage.input_tokens, next to the cache counts under our names.
 * Checked in these published versions' code; earlier ones report no cache
 * counts, and later ones are taken as they are until checked.
 */
const UNCACHED_INPUT_SCOPES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["@traceloop/instrumentation-anthropic", new Set(["0.23.0", "0.24.0", "0.25.0", "0.26.0", "0.27.0"])],
]);

/** A whole number of tokens, or undefined. */
function countOf(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * The span's whole prompt, cache parts included, from a scope whose
 * gen_ai.usage.input_tokens leaves them out; `reported` otherwise. Its
 * reported value stays on the span as gen_ai.usage.input_tokens.
 */
function wholePrompt(attributes: Attributes, scope: Scope, reported: number): number {
  const versions = scope.name === null ? undefined : UNCACHED_INPUT_SCOPES.get(scope.name);
  if (versions === undefined || scope.version === null || !versions.has(scope.version)) {
    return reported;
  }
  const read = attributes.has(CACHE_READ_ATTRIBUTE) ? countOf(attributes.get(CACHE_READ_ATTRIBUTE)) : 0;
  const written = attributes.has(CACHE_CREATION_ATTRIBUTE) ? countOf(attributes.get(CACHE_CREATION_ATTRIBUTE)) : 0;
  if (read === undefined || written === undefined || read + written === 0) {
    // A malformed cache count already means no estimate; nothing to add.
    return reported;
  }
  attributes.set("gen_ai.usage.input_tokens", reported);
  const whole = reported + read + written;
  return Number.isSafeInteger(whole) ? whole : reported;
}

function convertSpan(span: unknown, serviceName: JsonValue | undefined, scope: Scope): WireSpan {
  if (!isRecord(span)) {
    // Passed on as it is: the validator says what is wrong with it.
    return { otlpSpan: span ?? null };
  }
  const attributes = readAttributes(span.attributes);
  copyAliases(attributes);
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
  const fromGenAiInput = countOf(attributes.get("gen_ai.usage.input_tokens")) !== undefined;
  const inputTokens = takeCount(attributes, "gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens", "ai.usage.promptTokens", "ai.usage.inputTokens");
  if (inputTokens !== undefined) {
    wire.inputTokens = fromGenAiInput ? wholePrompt(attributes, scope, inputTokens) : inputTokens;
  }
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
      const scope = isRecord(scopeSpans) && isRecord(scopeSpans.scope) ? scopeSpans.scope : {};
      const instrumentation: Scope = {
        name: typeof scope.name === "string" ? scope.name : null,
        version: typeof scope.version === "string" ? scope.version : null,
      };
      for (const span of list) {
        spans.push(convertSpan(span, serviceName, instrumentation));
      }
    }
  }
  return { ok: true, spans };
}
