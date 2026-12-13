import { createHash } from "node:crypto";

import { canonicalSha256 } from "./canonical";
import type { JsonObject, JsonValue } from "./types";

/**
 * Turns arbitrary values into JSON the AgentTrace server stores as is.
 * Every rule here exists because the server (or Postgres behind it) would
 * reject the whole batch otherwise, or because JSON.stringify would throw
 * or silently lose information.
 */

export const MAX_INT4 = 2_147_483_647;
/** cost_usd is NUMERIC(14, 8): below 1,000,000. */
export const MAX_COST_USD = 999_999.99999999;
export const MAX_NAME_LENGTH = 1024;
export const MAX_LABEL_LENGTH = 256;
/** error.message and error.stack: long enough for any real error. */
export const MAX_ERROR_TEXT_LENGTH = 32 * 1024;
/** Nesting beyond this is cut, so serializing cannot overflow the stack. */
export const MAX_DEPTH = 64;

/** Key of the object that replaces a payload over maxPayloadBytes. */
export const TRUNCATED_KEY = "agenttrace.truncated";
/**
 * Key, in that object, of the SHA-256 of the whole payload as canonical
 * JSON (see canonical.ts): replay compares inputs by it, since the
 * preview holds only the beginning.
 */
export const TRUNCATED_SHA256_KEY = "sha256";
/**
 * A truncated payload gets its sha256 only when its whole JSON is at most
 * this many times maxPayloadBytes. Hashing needs the whole value converted,
 * which for a large structure of many small parts takes seconds; above
 * this size the marker has no sha256 and replay cannot check that input.
 */
export const TRUNCATED_HASH_LIMIT_FACTOR = 8;

const REPLACEMENT_CHARACTER = "�";
const ELLIPSIS = "…";

// Postgres rejects U+0000 in TEXT and JSONB, and unpaired UTF-16
// surrogates in JSONB (truncated model output produces them).
const UNSTORABLE_TEXT_PATTERN =
  /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const UNSTORABLE_TEXT_GLOBAL = new RegExp(UNSTORABLE_TEXT_PATTERN.source, "g");

/** Replaces NUL characters and lone surrogates with U+FFFD. */
export function sanitizeText(text: string): string {
  return UNSTORABLE_TEXT_PATTERN.test(text)
    ? text.replace(UNSTORABLE_TEXT_GLOBAL, REPLACEMENT_CHARACTER)
    : text;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** Index at most `end` that does not split a surrogate pair. */
function safeCut(text: string, end: number): number {
  return end > 0 && end < text.length && isHighSurrogate(text.charCodeAt(end - 1)) ? end - 1 : end;
}

/**
 * Sanitized text of at most `maxLength` UTF-16 code units (the server's
 * measure). Longer text is cut, never inside a surrogate pair, and ends
 * with "…".
 */
export function clampText(text: string, maxLength: number): string {
  const clean = sanitizeText(text);
  if (clean.length <= maxLength) {
    return clean;
  }
  return clean.slice(0, safeCut(clean, maxLength - ELLIPSIS.length)) + ELLIPSIS;
}

/** Non-empty clamped text, or undefined (the server rejects empty labels). */
export function clampLabel(value: unknown, maxLength = MAX_LABEL_LENGTH): string | undefined {
  if (typeof value !== "string" || value.length === 0) {
    return undefined;
  }
  return clampText(value, maxLength);
}

/** A token count in the INTEGER column's range, or undefined if unusable. */
export function clampTokenCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.min(MAX_INT4, Math.max(0, Math.round(value)));
}

/** A cost the NUMERIC(14, 8) column holds, or undefined if unusable. */
export function clampCostUsd(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.min(MAX_COST_USD, Math.max(0, value));
}

/** String(value) that cannot throw (a throwing toString, a symbol). */
export function safeString(value: unknown): string {
  try {
    return typeof value === "symbol" ? value.toString() : String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

/** Reads a property; a throwing getter or Proxy trap reads as undefined. */
export function safeGet(target: object, key: PropertyKey): unknown {
  try {
    return Reflect.get(target, key);
  } catch {
    return undefined;
  }
}

/**
 * Conversion state. `minBytes` is a lower bound on the JSON size produced
 * so far; once it passes `budgetBytes` the payload will be truncated
 * whatever comes next, so the rest is skipped instead of converted.
 */
interface ConvertState {
  readonly budgetBytes: number;
  minBytes: number;
  exceeded: boolean;
  /** Objects on the path from the root: a repeat among them is a cycle. */
  readonly ancestors: object[];
}

function addBytes(state: ConvertState, bytes: number): void {
  state.minBytes += bytes;
  if (state.minBytes > state.budgetBytes) {
    state.exceeded = true;
  }
}

function convertString(text: string, state: ConvertState): string {
  // A string's JSON form has at least one byte per code unit plus quotes.
  const room = Math.max(0, state.budgetBytes - state.minBytes) + 1;
  addBytes(state, text.length + 2);
  // Only the beginning of an over-budget string can appear in the
  // truncated preview, so the rest is not worth sanitizing.
  const kept = text.length > room ? text.slice(0, safeCut(text, room)) : text;
  return sanitizeText(kept);
}

/**
 * Binary data is recorded as its length and the SHA-256 of its bytes, so two
 * binaries of the same length do not look equal to replay. Older recordings
 * have no hash ("[Binary N bytes]"): see legacyBinaryValue.
 */
function binaryMarker(bytes: Uint8Array): string {
  return `[Binary ${bytes.byteLength} bytes sha256:${createHash("sha256").update(bytes).digest("hex")}]`;
}

/** The bytes of an ArrayBuffer, SharedArrayBuffer or view (Buffer, typed array, DataView). */
function rawBytes(value: ArrayBufferLike | ArrayBufferView): Uint8Array {
  return ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : new Uint8Array(value);
}

const HASHED_BINARY = /^\[Binary (\d+) bytes sha256:[0-9a-f]{64}\]$/;

/**
 * The value as a recording from before binary hashes would hold it: every
 * "[Binary N bytes sha256:...]" marker cut back to "[Binary N bytes]".
 * Undefined when the value has no such marker. Replay compares a live input
 * this way too, so an old recording still matches, binaries by length only.
 */
export function legacyBinaryValue(value: JsonValue): JsonValue | undefined {
  let changed = false;
  const visit = (item: JsonValue): JsonValue => {
    if (typeof item === "string") {
      const match = HASHED_BINARY.exec(item);
      if (match === null) {
        return item;
      }
      changed = true;
      return `[Binary ${match[1]} bytes]`;
    }
    if (Array.isArray(item)) {
      return item.map(visit);
    }
    if (item !== null && typeof item === "object") {
      const result: JsonObject = {};
      for (const [key, child] of Object.entries(item)) {
        result[key] = visit(child);
      }
      return result;
    }
    return item;
  };
  const result = visit(value);
  return changed ? result : undefined;
}

function convertKey(key: unknown): string {
  return sanitizeText(typeof key === "string" ? key : safeString(key));
}

function convertEntries(
  entries: Iterable<[unknown, unknown]>,
  state: ConvertState,
  depth: number,
): JsonObject {
  const result: JsonObject = {};
  addBytes(state, 2);
  for (const [rawKey, rawValue] of entries) {
    if (state.exceeded) {
      break;
    }
    const value = convert(rawValue, state, depth + 1);
    if (value !== undefined) {
      const key = convertKey(rawKey);
      addBytes(state, key.length + 4);
      result[key] = value;
    }
  }
  return result;
}

function convertList(items: Iterable<unknown>, state: ConvertState, depth: number): JsonValue[] {
  const result: JsonValue[] = [];
  addBytes(state, 2);
  for (const item of items) {
    if (state.exceeded) {
      break;
    }
    // As in JSON.stringify, a value with no JSON form is null in a list.
    result.push(convert(item, state, depth + 1) ?? null);
    addBytes(state, 1);
  }
  return result;
}

function* arrayItems(array: readonly unknown[]): Generator<unknown> {
  // By index, so holes in sparse arrays come out as null.
  for (let index = 0; index < array.length; index += 1) {
    yield safeGet(array, index);
  }
}

function* ownEntries(object: object): Generator<[string, unknown]> {
  for (const key of Object.keys(object)) {
    yield [key, safeGet(object, key)];
  }
}

function convertObject(value: object, state: ConvertState, depth: number): JsonValue | undefined {
  if (state.ancestors.includes(value)) {
    return convertString("[Circular]", state);
  }
  if (depth >= MAX_DEPTH) {
    return convertString("[Too deep]", state);
  }

  // Buffer before toJSON: Buffer.prototype.toJSON would list every byte.
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return convertString(binaryMarker(rawBytes(value)), state);
  }
  if (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer) {
    return convertString(binaryMarker(rawBytes(value)), state);
  }
  if (value instanceof Date) {
    const time = value.getTime();
    // JSON.stringify writes an invalid date as null.
    return Number.isNaN(time) ? null : convertString(new Date(time).toISOString(), state);
  }
  if (value instanceof Error) {
    const name = safeGet(value, "name");
    const message = safeGet(value, "message");
    return convertEntries(
      [
        ["name", typeof name === "string" ? name : "Error"],
        ["message", typeof message === "string" ? message : safeString(message)],
      ],
      state,
      depth,
    );
  }
  if (
    value instanceof String ||
    value instanceof Number ||
    value instanceof Boolean
  ) {
    return convert(value.valueOf(), state, depth);
  }

  state.ancestors.push(value);
  try {
    if (Array.isArray(value)) {
      return convertList(arrayItems(value), state, depth);
    }
    if (value instanceof Map) {
      return convertEntries(value.entries(), state, depth);
    }
    if (value instanceof Set) {
      return convertList(value.values(), state, depth);
    }

    const toJSON = safeGet(value, "toJSON");
    if (typeof toJSON === "function") {
      // URL, Decimal and similar define their JSON form; a cycle back to
      // `value` through it is still caught by `ancestors`.
      return convert(Reflect.apply(toJSON, value, [""]), state, depth + 1);
    }

    return convertEntries(ownEntries(value), state, depth);
  } finally {
    state.ancestors.pop();
  }
}

function convert(value: unknown, state: ConvertState, depth: number): JsonValue | undefined {
  if (state.exceeded) {
    return null;
  }

  switch (typeof value) {
    case "string":
      return convertString(value, state);
    case "number": {
      if (!Number.isFinite(value)) {
        addBytes(state, 4);
        return null;
      }
      const number = Object.is(value, -0) ? 0 : value;
      addBytes(state, String(number).length);
      return number;
    }
    case "boolean":
      addBytes(state, value ? 4 : 5);
      return value;
    case "bigint":
      return convertString(value.toString(), state);
    case "undefined":
    case "function":
    case "symbol":
      return undefined;
    default:
      break;
  }

  if (value === null) {
    addBytes(state, 4);
    return null;
  }

  try {
    return convertObject(value as object, state, depth);
  } catch {
    // A Proxy whose traps throw, a toJSON that throws, and the like.
    return convertString("[Unserializable]", state);
  }
}

/**
 * The whole JSON value of `value`, or undefined when its JSON is over
 * `budgetBytes` (conversion then stops early) or it has no JSON form. An
 * unexceeded budget means nothing was cut: a string is cut only when it
 * alone would pass the budget.
 */
function convertWhole(value: unknown, budgetBytes: number): JsonValue | undefined {
  const state: ConvertState = { budgetBytes, minBytes: 0, exceeded: false, ancestors: [] };
  const converted = convert(value, state, 0);
  return state.exceeded ? undefined : converted;
}

/** Approximate JSON value of anything, for error descriptions and the like. */
export function toJsonValue(value: unknown, budgetBytes = Number.MAX_SAFE_INTEGER): JsonValue | undefined {
  return convert(value, { budgetBytes, minBytes: 0, exceeded: false, ancestors: [] }, 0);
}

/** UTF-8 bytes of one code point once JSON.stringify has escaped it. */
function jsonEscapedBytes(codePoint: number): number {
  if (codePoint === 0x22 || codePoint === 0x5c) {
    return 2;
  }
  if (codePoint < 0x20) {
    // \b \t \n \f \r have two-character escapes; the rest are \u00XX.
    return [0x08, 0x09, 0x0a, 0x0c, 0x0d].includes(codePoint) ? 2 : 6;
  }
  if (codePoint < 0x80) {
    return 1;
  }
  if (codePoint < 0x800) {
    return 2;
  }
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
    // A lone surrogate, which JSON.stringify escapes as \uXXXX.
    return 6;
  }
  return codePoint < 0x10000 ? 3 : 4;
}

/**
 * The longest prefix of `text` whose JSON-escaped UTF-8 form fits in
 * `maxBytes`, cut between code points so no surrogate pair is split.
 */
export function prefixWithinJsonBytes(text: string, maxBytes: number): string {
  let bytes = 0;
  let index = 0;
  while (index < text.length) {
    const codePoint = text.codePointAt(index) ?? 0;
    const size = jsonEscapedBytes(codePoint);
    if (bytes + size > maxBytes) {
      break;
    }
    bytes += size;
    index += codePoint > 0xffff ? 2 : 1;
  }
  return text.slice(0, index);
}

export interface Payload {
  value: JsonValue;
  truncated: boolean;
}

/**
 * The object that stands in for a payload over the limit: clearly marked,
 * with the SHA-256 of the whole payload, the beginning of it (as text),
 * and within `maxBytes`.
 */
function truncationMarker(partial: JsonValue, sha256: string | undefined, maxBytes: number): JsonObject {
  const text = typeof partial === "string" ? partial : JSON.stringify(partial);
  const marker: JsonObject = { [TRUNCATED_KEY]: true, limitBytes: maxBytes };
  if (sha256 !== undefined) {
    marker[TRUNCATED_SHA256_KEY] = sha256;
  }
  marker.preview = "";
  const overhead = Buffer.byteLength(JSON.stringify(marker), "utf8") + Buffer.byteLength(ELLIPSIS);
  marker.preview = prefixWithinJsonBytes(text, Math.max(0, maxBytes - overhead)) + ELLIPSIS;
  return marker;
}

/**
 * Serializes one payload field (input, output or attributes). Returns
 * undefined when the value has no JSON form, so the field is omitted. A
 * value whose JSON is over `maxBytes` UTF-8 bytes is replaced by a
 * truncation marker of at most `maxBytes`.
 *
 * The marker's sha256 is of the whole value, which conversion stopped
 * reading once it was over the limit; so a truncated value is converted a
 * second time, up to TRUNCATED_HASH_LIMIT_FACTOR × maxBytes. That costs
 * time in proportion to that bound, and runs the value's getters again,
 * but only for payloads over the limit.
 */
export function serializePayload(value: unknown, maxBytes: number): Payload | undefined {
  const state: ConvertState = { budgetBytes: maxBytes, minBytes: 0, exceeded: false, ancestors: [] };
  const converted = convert(value, state, 0);
  if (converted === undefined) {
    return undefined;
  }

  if (!state.exceeded && Buffer.byteLength(JSON.stringify(converted), "utf8") <= maxBytes) {
    return { value: converted, truncated: false };
  }
  // Not exceeded: the converted value is already whole, only its exact
  // size was over the limit.
  const whole = state.exceeded ? convertWhole(value, maxBytes * TRUNCATED_HASH_LIMIT_FACTOR) : converted;
  const sha256 = whole === undefined ? undefined : canonicalSha256(whole);
  return { value: truncationMarker(converted, sha256, maxBytes), truncated: true };
}

export interface SerializedError {
  type?: string;
  message: string;
  stack?: string;
}

/**
 * The span error for anything thrown. Non-Error values (`throw "x"`,
 * `throw null`) get a message and no type; getters that throw are read
 * as missing.
 */
/**
 * The error's type: its name, or its class's name when the name is the
 * inherited "Error". SDK error classes often leave name unset: openai's
 * BadRequestError has the name "Error".
 */
function errorType(error: object, name: unknown): string | undefined {
  if (name === "Error") {
    const constructor = safeGet(error, "constructor");
    const className = typeof constructor === "function" ? safeGet(constructor, "name") : undefined;
    if (typeof className === "string" && className !== "" && className !== "Object") {
      return clampLabel(className);
    }
  }
  return clampLabel(name);
}

export function describeError(error: unknown): SerializedError {
  if (error === null || (typeof error !== "object" && typeof error !== "function")) {
    return { message: clampText(safeString(error), MAX_ERROR_TEXT_LENGTH) };
  }

  const name = safeGet(error, "name");
  const message = safeGet(error, "message");
  const stack = safeGet(error, "stack");

  let text: string;
  if (typeof message === "string") {
    text = message;
  } else {
    const json = toJsonValue(error, MAX_ERROR_TEXT_LENGTH);
    text = json === undefined ? safeString(error) : JSON.stringify(json);
  }

  const result: SerializedError = { message: clampText(text, MAX_ERROR_TEXT_LENGTH) };
  const type = errorType(error, name);
  if (type !== undefined) {
    result.type = type;
  }
  if (typeof stack === "string" && stack.length > 0) {
    result.stack = clampText(stack, MAX_ERROR_TEXT_LENGTH);
  }
  return result;
}
