import { exceedsJsonDepth, MAX_JSON_DEPTH, type JsonObject, type JsonValue } from "../../shared/json";
import { isRecord } from "../../shared/validation";
import { SPAN_KINDS, SPAN_STATUSES, type IngestSpan, type SpanError } from "./types";

/**
 * Validation for POST /v1/spans. A batch is all-or-nothing, and every rule
 * here mirrors a database constraint: one span Postgres would reject fails
 * the whole transaction, so it must be caught here as a 400 that names the
 * span and field, not discovered there as a 500.
 *
 * Optional fields may be omitted, and a null counts as omitted, except for
 * `input` and `output`, where null is a recorded value.
 */

export const MAX_SPANS_PER_BATCH = 1000;
/** Issues listed in one response; the message still counts all of them. */
export const MAX_REPORTED_ISSUES = 100;
/** Top-level keys of a span's attributes. OpenTelemetry's default limit is 128. */
export const MAX_ATTRIBUTES_PER_SPAN = 256;
export const MAX_NAME_LENGTH = 1024;
/** For short labels: model, provider, error.type. */
export const MAX_LABEL_LENGTH = 256;

const MAX_INT4 = 2_147_483_647;
/** Last millisecond of 9999 UTC; later instants have no 4-digit-year ISO form. */
const MAX_TIMESTAMP_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
/** cost_usd is NUMERIC(14, 8): six digits before the decimal point. */
const COST_USD_LIMIT = 1_000_000;

export type SpanIssue = { index: number; field: string; message: string };

export type SpanBatchResult =
  | { ok: true; spans: IngestSpan[] }
  | { ok: false; message: string; issues: SpanIssue[] };

type Report = (field: string, message: string) => void;

const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/;
const ALL_ZEROS_PATTERN = /^0+$/;

// RFC 3339 with uppercase T and an explicit offset; a timestamp without
// one would be read in the database session's time zone.
const TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|([+-])(\d{2}):(\d{2}))$/;

// Postgres rejects U+0000 in TEXT and JSONB, and unpaired UTF-16
// surrogates in JSONB. Truncated LLM output produces the latter.
const UNSTORABLE_TEXT_PATTERN =
  /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const UNSTORABLE_TEXT_MESSAGE =
  "contains a NUL character (\\u0000) or an unpaired UTF-16 surrogate, which cannot be stored";

/** Well-formed trace id: 32 lowercase hex characters. */
export function isTraceId(value: string): boolean {
  return TRACE_ID_PATTERN.test(value);
}

/** Well-formed span id: 16 lowercase hex characters. */
export function isSpanId(value: string): boolean {
  return SPAN_ID_PATTERN.test(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/** Present and not null: the meaning of "set" for nullable optional fields. */
function isSet(record: Record<string, unknown>, key: string): boolean {
  return hasOwn(record, key) && record[key] !== null;
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && allowed.some((candidate) => candidate === value);
}

function daysInMonth(year: number, month: number): number {
  // Day 0 of the following month is the last day of `month` (1-based).
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Epoch milliseconds for an RFC 3339 timestamp with an explicit offset, or
 * null. Calendar fields are range-checked by hand because Date.parse
 * silently rolls 2026-02-30 over to March 2, while Postgres rejects it.
 * Fractional seconds beyond milliseconds are truncated.
 */
export function parseTimestamp(value: unknown): number | null {
  if (typeof value !== "string") {
    return null;
  }

  const match = TIMESTAMP_PATTERN.exec(value);
  if (match === null) {
    return null;
  }

  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const fraction = match[7] ?? "";
  const offsetSign = match[8];

  if (
    year < 1970 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }

  let offsetMinutes = 0;
  if (offsetSign !== undefined) {
    const offsetHours = Number(match[9]);
    const offsetRemainder = Number(match[10]);
    if (offsetHours > 23 || offsetRemainder > 59) {
      return null;
    }
    offsetMinutes = (offsetSign === "-" ? -1 : 1) * (offsetHours * 60 + offsetRemainder);
  }

  const millisecond = Number(fraction.slice(0, 3).padEnd(3, "0"));
  const epochMs =
    Date.UTC(year, month - 1, day, hour, minute, second, millisecond) - offsetMinutes * 60_000;

  // The range applies to the UTC instant, after the offset: 9999-12-31T23:30
  // at -01:00 is in year 10000, which toISOString writes as "+010000-…" and
  // Postgres rejects.
  return epochMs >= 0 && epochMs <= MAX_TIMESTAMP_MS ? epochMs : null;
}

/**
 * Path (relative to the value) of the first string or object key that
 * Postgres cannot store, or null. Iterative so deeply nested payloads
 * cannot overflow the stack.
 */
function findUnstorableText(root: unknown): string | null {
  const pending: Array<{ value: unknown; path: string }> = [{ value: root, path: "" }];

  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const { value, path } = entry;

    if (typeof value === "string") {
      if (UNSTORABLE_TEXT_PATTERN.test(value)) {
        return path;
      }
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => pending.push({ value: item, path: `${path}[${index}]` }));
    } else if (isRecord(value)) {
      for (const [key, item] of Object.entries(value)) {
        if (UNSTORABLE_TEXT_PATTERN.test(key)) {
          return path;
        }
        pending.push({ value: item, path: `${path}.${key}` });
      }
    }
  }

  return null;
}

/**
 * False (after reporting) if `value` nests too deep or holds text Postgres
 * cannot store. Depth comes first: nothing else walks the value until it
 * is known to be shallow enough.
 */
function checkJson(value: unknown, field: string, report: Report): boolean {
  if (exceedsJsonDepth(value)) {
    report(field, `must not be nested more than ${MAX_JSON_DEPTH} levels deep`);
    return false;
  }
  return checkStorable(value, field, report);
}

/** False (after reporting) if `value` holds text Postgres cannot store. */
function checkStorable(value: unknown, field: string, report: Report): boolean {
  const path = findUnstorableText(value);
  if (path === null) {
    return true;
  }

  report(`${field}${path}`, UNSTORABLE_TEXT_MESSAGE);
  return false;
}

function readHexId(
  raw: unknown,
  field: string,
  pattern: RegExp,
  hexLength: number,
  report: Report,
): string | undefined {
  if (typeof raw !== "string" || !pattern.test(raw)) {
    report(field, `must be ${hexLength} lowercase hex characters`);
    return undefined;
  }

  // OpenTelemetry treats an all-zero id as invalid.
  if (ALL_ZEROS_PATTERN.test(raw)) {
    report(field, "must not be all zeros");
    return undefined;
  }

  return raw;
}

function readText(
  raw: unknown,
  field: string,
  maxLength: number,
  report: Report,
): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) {
    report(field, "must be a non-empty string");
    return undefined;
  }

  if (raw.length > maxLength) {
    report(field, `must be at most ${maxLength} characters`);
    return undefined;
  }

  return checkStorable(raw, field, report) ? raw : undefined;
}

function readTimestamp(raw: unknown, field: string, report: Report): number | undefined {
  const epochMs = parseTimestamp(raw);
  if (epochMs === null) {
    report(
      field,
      "must be an RFC 3339 timestamp from 1970 on with a Z or ±hh:mm offset, " +
        "such as 2026-01-01T12:00:00.000Z",
    );
    return undefined;
  }

  return epochMs;
}

function readTokenCount(raw: unknown, field: string, report: Report): number | undefined {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > MAX_INT4) {
    report(field, `must be an integer from 0 to ${MAX_INT4}`);
    return undefined;
  }

  return raw;
}

function readSequence(raw: unknown, report: Report): number | undefined {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > MAX_INT4) {
    report("sequence", `must be an integer from 0 to ${MAX_INT4}`);
    return undefined;
  }

  return raw;
}

function readCostUsd(raw: unknown, field: string, report: Report): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw >= COST_USD_LIMIT) {
    report(field, `must be a number from 0 up to (not including) ${COST_USD_LIMIT}`);
    return undefined;
  }

  return raw;
}

function readAttributes(raw: unknown, report: Report): JsonObject | undefined {
  if (!isRecord(raw)) {
    report("attributes", "must be a JSON object");
    return undefined;
  }

  const count = Object.keys(raw).length;
  if (count > MAX_ATTRIBUTES_PER_SPAN) {
    report("attributes", `must have at most ${MAX_ATTRIBUTES_PER_SPAN} keys; got ${count}`);
    return undefined;
  }

  // Parsed from the JSON request body, so every nested value is JSON.
  return checkJson(raw, "attributes", report) ? (raw as JsonObject) : undefined;
}

function readSpanError(raw: unknown, report: Report): SpanError | undefined {
  if (!isRecord(raw)) {
    report("error", 'must be a JSON object with a string "message"');
    return undefined;
  }

  const { message } = raw;
  if (typeof message !== "string") {
    report("error.message", "must be a string");
  }

  const type = isSet(raw, "type")
    ? readText(raw.type, "error.type", MAX_LABEL_LENGTH, report)
    : null;

  let stack: string | null | undefined = null;
  if (isSet(raw, "stack")) {
    stack = typeof raw.stack === "string" ? raw.stack : undefined;
    if (stack === undefined) {
      report("error.stack", "must be a string");
    }
  }

  if (typeof message !== "string" || type === undefined || stack === undefined) {
    return undefined;
  }

  if (!checkStorable(message, "error.message", report)) {
    return undefined;
  }
  if (stack !== null && !checkStorable(stack, "error.stack", report)) {
    return undefined;
  }

  // Unknown keys are dropped so stored errors always have the same shape.
  const error: SpanError = { message };
  if (type !== null) {
    error.type = type;
  }
  if (stack !== null) {
    error.stack = stack;
  }
  return error;
}

/**
 * Reads optional field `key` with `read`: null when not set, undefined when
 * set but invalid (already reported), the value otherwise.
 */
function readOptional<T>(
  record: Record<string, unknown>,
  key: string,
  read: (raw: unknown) => T | undefined,
): T | null | undefined {
  return isSet(record, key) ? read(record[key]) : null;
}

function validateSpan(raw: unknown, index: number, issues: SpanIssue[]): IngestSpan | null {
  const issuesBefore = issues.length;
  const report: Report = (field, message) => issues.push({ index, field, message });

  if (!isRecord(raw)) {
    report("span", "must be a JSON object");
    return null;
  }

  const traceId = readHexId(raw.traceId, "traceId", TRACE_ID_PATTERN, 32, report);
  const spanId = readHexId(raw.spanId, "spanId", SPAN_ID_PATTERN, 16, report);
  const parentSpanId = readOptional(raw, "parentSpanId", (value) =>
    readHexId(value, "parentSpanId", SPAN_ID_PATTERN, 16, report),
  );
  if (typeof parentSpanId === "string" && parentSpanId === spanId) {
    report("parentSpanId", "must differ from spanId");
  }

  const name = readText(raw.name, "name", MAX_NAME_LENGTH, report);

  const kind = isOneOf(raw.kind, SPAN_KINDS) ? raw.kind : undefined;
  if (kind === undefined) {
    report("kind", `must be one of: ${SPAN_KINDS.join(", ")}`);
  }

  const status = isOneOf(raw.status, SPAN_STATUSES) ? raw.status : undefined;
  if (status === undefined) {
    report("status", `must be one of: ${SPAN_STATUSES.join(", ")}`);
  }

  const startMs = readTimestamp(raw.startTime, "startTime", report);
  const endMs = readTimestamp(raw.endTime, "endTime", report);
  if (startMs !== undefined && endMs !== undefined && endMs < startMs) {
    report("endTime", "must not be earlier than startTime");
  }
  const sequence = readOptional(raw, "sequence", (value) => readSequence(value, report));

  // The database requires status "error" exactly when an error is stored.
  const error = readOptional(raw, "error", (value) => readSpanError(value, report));
  if (status === "error" && error === null) {
    report("error", 'is required when status is "error"');
  }
  if (status === "ok" && isSet(raw, "error")) {
    report("error", 'must be omitted when status is "ok"');
  }

  const model = readOptional(raw, "model", (value) =>
    readText(value, "model", MAX_LABEL_LENGTH, report),
  );
  const provider = readOptional(raw, "provider", (value) =>
    readText(value, "provider", MAX_LABEL_LENGTH, report),
  );
  const inputTokens = readOptional(raw, "inputTokens", (value) =>
    readTokenCount(value, "inputTokens", report),
  );
  const outputTokens = readOptional(raw, "outputTokens", (value) =>
    readTokenCount(value, "outputTokens", report),
  );
  const costUsd = readOptional(raw, "costUsd", (value) => readCostUsd(value, "costUsd", report));
  const attributes = readOptional(raw, "attributes", (value) => readAttributes(value, report));

  const hasInput = hasOwn(raw, "input");
  const hasOutput = hasOwn(raw, "output");
  if (hasInput) {
    checkJson(raw.input, "input", report);
  }
  if (hasOutput) {
    checkJson(raw.output, "output", report);
  }

  if (
    issues.length > issuesBefore ||
    traceId === undefined ||
    spanId === undefined ||
    parentSpanId === undefined ||
    name === undefined ||
    kind === undefined ||
    status === undefined ||
    startMs === undefined ||
    endMs === undefined ||
    sequence === undefined ||
    error === undefined ||
    model === undefined ||
    provider === undefined ||
    inputTokens === undefined ||
    outputTokens === undefined ||
    costUsd === undefined ||
    attributes === undefined
  ) {
    return null;
  }

  const span: IngestSpan = {
    traceId,
    spanId,
    parentSpanId,
    name,
    kind,
    status,
    startTime: new Date(startMs).toISOString(),
    endTime: new Date(endMs).toISOString(),
    sequence,
    error,
    model,
    provider,
    inputTokens,
    outputTokens,
    costUsd,
    // The server's to set: a costSource or costNote in the request is not read.
    costSource: costUsd === null ? null : "reported",
    costNote: null,
    attributes: attributes ?? {},
  };

  // Parsed from the JSON request body, so these are JSON values.
  if (hasInput) {
    span.input = raw.input as JsonValue;
  }
  if (hasOutput) {
    span.output = raw.output as JsonValue;
  }

  return span;
}

/** `traceId/spanId` when both ids are well formed, for duplicate detection. */
function spanKey(raw: unknown): string | null {
  if (!isRecord(raw)) {
    return null;
  }

  const { traceId, spanId } = raw;
  if (
    typeof traceId !== "string" ||
    typeof spanId !== "string" ||
    !TRACE_ID_PATTERN.test(traceId) ||
    !SPAN_ID_PATTERN.test(spanId)
  ) {
    return null;
  }

  return `${traceId}/${spanId}`;
}

function rejectBatch(message: string): SpanBatchResult {
  return { ok: false, message, issues: [] };
}

/**
 * Validates a POST /v1/spans body. Every span is checked and every problem
 * is collected (up to MAX_REPORTED_ISSUES listed), so a client sees all of
 * them at once. Any problem rejects the whole batch.
 */
export function validateSpanBatch(body: unknown): SpanBatchResult {
  if (!isRecord(body) || !Array.isArray(body.spans)) {
    return rejectBatch('Request body must be a JSON object with a "spans" array');
  }

  const rawSpans: unknown[] = body.spans;
  if (rawSpans.length === 0) {
    return rejectBatch("spans must contain at least 1 span");
  }
  if (rawSpans.length > MAX_SPANS_PER_BATCH) {
    return rejectBatch(
      `spans must contain at most ${MAX_SPANS_PER_BATCH} spans; got ${rawSpans.length}`,
    );
  }

  const issues: SpanIssue[] = [];
  const spans: IngestSpan[] = [];
  const firstIndexByKey = new Map<string, number>();

  rawSpans.forEach((raw, index) => {
    const span = validateSpan(raw, index, issues);
    if (span !== null) {
      spans.push(span);
    }

    const key = spanKey(raw);
    if (key === null) {
      return;
    }

    const firstIndex = firstIndexByKey.get(key);
    if (firstIndex === undefined) {
      firstIndexByKey.set(key, index);
    } else {
      issues.push({
        index,
        field: "spanId",
        message: `repeats the traceId and spanId of the span at index ${firstIndex}`,
      });
    }
  });

  if (issues.length === 0) {
    return { ok: true, spans };
  }

  const invalidSpanCount = new Set(issues.map((issue) => issue.index)).size;
  const listed = issues.slice(0, MAX_REPORTED_ISSUES);
  const listedNote =
    listed.length < issues.length ? `; the first ${listed.length} are listed` : "";

  return {
    ok: false,
    message:
      `Batch rejected, no spans were stored: ${issues.length} problem(s) in ` +
      `${invalidSpanCount} span(s)${listedNote}`,
    issues: listed,
  };
}
