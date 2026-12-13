import type { JsonObject, JsonValue, SpanKind, SpanStatus } from "../types";
import { USER_AGENT } from "../version";
import { ReplaySetupError } from "./errors";
import type { Cassette, CassetteSpan } from "./types";

const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/;
const SPAN_KINDS: readonly SpanKind[] = ["agent", "llm", "tool", "retrieval", "function"];
/** How long a cassette download may take. */
export const CASSETTE_TIMEOUT_MS = 30_000;
/** Problems listed in an invalid_cassette message, at most. */
const MAX_LISTED_PROBLEMS = 5;

export function isTraceId(value: unknown): value is string {
  return typeof value === "string" && TRACE_ID_PATTERN.test(value);
}

export function isSpanId(value: unknown): value is string {
  return typeof value === "string" && SPAN_ID_PATTERN.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  return isRecord(value);
}

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function nullableNumber(value: unknown): number | null | undefined {
  if (value === null || value === undefined) {
    return null;
  }
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nullableText(value: unknown): string | null | undefined {
  if (value === null || value === undefined) {
    return null;
  }
  return typeof value === "string" ? value : undefined;
}

/** One span, checked field by field; problems are added to `problems`. */
function readSpan(raw: unknown, index: number, problems: string[]): CassetteSpan | undefined {
  const where = `spans[${index}]`;
  if (!isRecord(raw)) {
    problems.push(`${where} is not an object`);
    return undefined;
  }
  const before = problems.length;
  const problem = (field: string, rule: string) => problems.push(`${where}.${field} ${rule}`);

  if (!isSpanId(raw.spanId)) {
    problem("spanId", "must be 16 lowercase hex characters");
  }
  const parentSpanId = raw.parentSpanId ?? null;
  if (parentSpanId !== null && !isSpanId(parentSpanId)) {
    problem("parentSpanId", "must be null or 16 lowercase hex characters");
  }
  if (typeof raw.name !== "string") {
    problem("name", "must be a string");
  }
  const kind = SPAN_KINDS.find((candidate) => candidate === raw.kind);
  if (kind === undefined) {
    problem("kind", `must be one of ${SPAN_KINDS.join(", ")}`);
  }
  if (typeof raw.sequence !== "number" || !Number.isInteger(raw.sequence) || raw.sequence < 0) {
    problem("sequence", "must be a non-negative integer");
  }
  if (typeof raw.startTime !== "string" || typeof raw.endTime !== "string") {
    problem("startTime/endTime", "must be strings");
  }
  const status: SpanStatus | undefined = raw.status === "ok" || raw.status === "error" ? raw.status : undefined;
  if (status === undefined) {
    problem("status", 'must be "ok" or "error"');
  }
  const attributes = raw.attributes ?? {};
  if (!isJsonObject(attributes)) {
    problem("attributes", "must be an object");
  }
  let error: CassetteSpan["error"];
  if (raw.error !== undefined && raw.error !== null) {
    if (!isRecord(raw.error) || typeof raw.error.message !== "string") {
      problem("error", "must be an object with a message");
    } else {
      error = { message: raw.error.message };
      if (typeof raw.error.type === "string") {
        error.type = raw.error.type;
      }
      if (typeof raw.error.stack === "string") {
        error.stack = raw.error.stack;
      }
    }
  }
  if (status === "error" && error === undefined && problems.length === before) {
    problem("error", "must be present when status is error");
  }
  const model = nullableText(raw.model);
  const provider = nullableText(raw.provider);
  if (model === undefined || provider === undefined) {
    problem("model/provider", "must be strings or null");
  }
  const usage = isRecord(raw.usage) ? raw.usage : {};
  const inputTokens = nullableNumber(usage.inputTokens);
  const outputTokens = nullableNumber(usage.outputTokens);
  const costUsd = nullableNumber(usage.costUsd);
  if (inputTokens === undefined || outputTokens === undefined || costUsd === undefined) {
    problem("usage", "must hold numbers or nulls");
  }

  if (
    problems.length > before ||
    kind === undefined ||
    status === undefined ||
    !isJsonObject(attributes) ||
    model === undefined ||
    provider === undefined ||
    inputTokens === undefined ||
    outputTokens === undefined ||
    costUsd === undefined
  ) {
    return undefined;
  }

  const span: CassetteSpan = {
    spanId: raw.spanId as string,
    parentSpanId: parentSpanId as string | null,
    name: raw.name as string,
    kind,
    sequence: raw.sequence as number,
    startTime: raw.startTime as string,
    endTime: raw.endTime as string,
    status,
    attributes,
    model,
    provider,
    usage: { inputTokens, outputTokens, costUsd },
  };
  // Absent stays absent: it means not recorded, unlike a recorded null.
  if (hasOwn(raw, "input")) {
    span.input = raw.input as JsonValue;
  }
  if (hasOwn(raw, "output")) {
    span.output = raw.output as JsonValue;
  }
  if (error !== undefined) {
    span.error = error;
  }
  return span;
}

/**
 * Checks that `value` is a cassette this SDK can replay, and returns it
 * typed. Throws ReplaySetupError invalid_cassette, listing the first few
 * problems, otherwise. Payloads (input, output, attributes) are taken as
 * the JSON they are.
 */
export function validateCassette(value: unknown): Cassette {
  const invalid = (message: string) => new ReplaySetupError("invalid_cassette", `Invalid cassette: ${message}`);
  if (!isRecord(value)) {
    throw invalid("not an object");
  }
  if (value.format !== "agenttrace.cassette") {
    throw invalid('format must be "agenttrace.cassette"');
  }
  if (value.version !== 1) {
    throw invalid(`version ${JSON.stringify(value.version)} is not supported; this SDK reads version 1`);
  }
  const trace = value.trace;
  if (!isRecord(trace) || !isTraceId(trace.traceId) || typeof trace.name !== "string") {
    throw invalid("trace must be an object with a traceId (32 lowercase hex characters) and a name");
  }
  if (!Array.isArray(value.spans) || value.spans.length === 0) {
    throw invalid("spans must be a non-empty array");
  }

  const problems: string[] = [];
  const spans: CassetteSpan[] = [];
  value.spans.forEach((raw: unknown, index) => {
    const span = readSpan(raw, index, problems);
    if (span !== undefined) {
      spans.push(span);
    }
  });

  const ids = new Set<string>();
  const sequences = new Set<number>();
  for (const span of spans) {
    if (ids.has(span.spanId)) {
      problems.push(`span ${span.spanId} appears twice`);
    }
    if (sequences.has(span.sequence)) {
      problems.push(`sequence ${span.sequence} appears twice`);
    }
    ids.add(span.spanId);
    sequences.add(span.sequence);
  }
  if (problems.length === 0 && !spans.some((span) => span.parentSpanId === null)) {
    problems.push("no span is a root (parentSpanId null)");
  }
  if (problems.length > 0) {
    const listed = problems.slice(0, MAX_LISTED_PROBLEMS).join("; ");
    const more = problems.length > MAX_LISTED_PROBLEMS ? ` (and ${problems.length - MAX_LISTED_PROBLEMS} more)` : "";
    throw invalid(`${listed}${more}`);
  }

  spans.sort((a, b) => a.sequence - b.sequence);
  return {
    format: "agenttrace.cassette",
    version: 1,
    exportedAt: typeof value.exportedAt === "string" ? value.exportedAt : "",
    trace: {
      traceId: trace.traceId,
      name: trace.name,
      status: trace.status === "error" ? "error" : "ok",
      startedAt: typeof trace.startedAt === "string" ? trace.startedAt : "",
      endedAt: typeof trace.endedAt === "string" ? trace.endedAt : "",
      durationMs: typeof trace.durationMs === "number" ? trace.durationMs : 0,
      spanCount: typeof trace.spanCount === "number" ? trace.spanCount : spans.length,
    },
    spans,
  };
}

/** A GET with fetch's own signature: the SDK's FetchLike only sends spans. */
export type CassetteFetch = (
  url: string,
  init: { method: "GET"; headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ status: number; text(): Promise<string> }>;

function globalCassetteFetch(): CassetteFetch | undefined {
  if (typeof globalThis.fetch !== "function") {
    return undefined;
  }
  return (url, init) => globalThis.fetch(url, init);
}

function errorMessage(text: string): string {
  try {
    const body: unknown = JSON.parse(text);
    if (isRecord(body) && isRecord(body.error) && typeof body.error.message === "string") {
      return body.error.message;
    }
  } catch {
    // Not JSON: say nothing more than the status.
  }
  return "";
}

function errorCode(text: string): string {
  try {
    const body: unknown = JSON.parse(text);
    if (isRecord(body) && isRecord(body.error) && typeof body.error.code === "string") {
      return body.error.code;
    }
  } catch {
    // Not JSON.
  }
  return "";
}

/**
 * Downloads and validates the cassette of `traceId` from the server.
 * Every failure is a ReplaySetupError: no_server (nothing configured, the
 * server unreachable, or a server error), unauthorized, cassette_not_found,
 * not_replayable (the server's 409s) or invalid_cassette.
 */
export async function fetchCassette(
  server: { baseUrl: string; apiKey: string } | undefined,
  traceId: string,
  fetchImpl: CassetteFetch | undefined = globalCassetteFetch(),
): Promise<Cassette> {
  if (server === undefined) {
    throw new ReplaySetupError(
      "no_server",
      "Replaying a sourceTraceId needs the AgentTrace server: set apiKey (or AGENTTRACE_API_KEY) and keep the SDK " +
        "enabled, or pass a cassette instead.",
    );
  }
  if (fetchImpl === undefined) {
    throw new ReplaySetupError("no_server", "There is no global fetch to download the cassette with (Node.js 20 or later has one).");
  }
  const url = `${server.baseUrl}/v1/traces/${traceId}/cassette`;

  let status: number;
  let text: string;
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { authorization: `Bearer ${server.apiKey}`, accept: "application/json", "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(CASSETTE_TIMEOUT_MS),
    });
    status = response.status;
    text = await response.text();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ReplaySetupError("no_server", `Could not reach the AgentTrace server at ${server.baseUrl}: ${reason}`);
  }

  const detail = errorMessage(text);
  const suffix = detail === "" ? "" : `: ${detail}`;
  if (status === 401 || status === 403) {
    throw new ReplaySetupError("unauthorized", `The server refused the API key (HTTP ${status})${suffix}`);
  }
  if (status === 404) {
    throw new ReplaySetupError("cassette_not_found", `The server has no trace ${traceId} in this key's project${suffix}`);
  }
  if (status === 409) {
    // trace_incomplete (no root yet) and not_replayable (spans without a
    // sequence) both mean the recording cannot be replayed now.
    const code = errorCode(text);
    throw new ReplaySetupError(
      "not_replayable",
      `Trace ${traceId} cannot be replayed${code === "" ? "" : ` (${code})`}${suffix}`,
    );
  }
  if (status !== 200) {
    throw new ReplaySetupError("no_server", `The server answered HTTP ${status} for the cassette${suffix}`);
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ReplaySetupError("invalid_cassette", "The server's cassette is not valid JSON");
  }
  return validateCassette(body);
}
