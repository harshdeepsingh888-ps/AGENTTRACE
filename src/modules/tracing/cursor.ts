import { isRecord } from "../../shared/validation";
import { isTraceId } from "./span-validation";
import type { TraceCursor } from "./types";

/**
 * Opaque cursors for GET /v1/traces: base64url of a small versioned JSON
 * object. Opaque so clients cannot depend on the format, which can then
 * change; versioned so an old cursor fails cleanly instead of being misread.
 * A cursor is a position, not a secret or a permission: every query is
 * still scoped to the API key's project.
 */

const CURSOR_VERSION = 1;

// Exactly what Date#toISOString produces for years 0000-9999. Stored
// timestamps have millisecond precision, so this round-trips exactly.
const ISO_MS_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** Generous bound on a cursor's length, so junk input is not decoded. */
const MAX_CURSOR_LENGTH = 256;

export function encodeCursor(cursor: TraceCursor): string {
  return Buffer.from(
    JSON.stringify({ v: CURSOR_VERSION, t: cursor.startTime, id: cursor.traceId }),
    "utf8",
  ).toString("base64url");
}

function isCanonicalIsoTimestamp(value: string): boolean {
  if (!ISO_MS_PATTERN.test(value)) {
    return false;
  }

  // Rejects calendar-invalid values such as 2026-02-30, which Date.parse
  // would roll over and which Postgres would refuse.
  const epochMs = Date.parse(value);
  return Number.isFinite(epochMs) && new Date(epochMs).toISOString() === value;
}

/** The cursor's position, or null if it is malformed, tampered with or from another version. */
export function decodeCursor(value: string): TraceCursor | null {
  if (value.length === 0 || value.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(value)) {
    return null;
  }

  // Node's decoder silently skips stray trailing characters; requiring the
  // canonical encoding means one cursor value per position.
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value) {
    return null;
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }

  if (!isRecord(decoded) || decoded.v !== CURSOR_VERSION) {
    return null;
  }

  const { t: startTime, id: traceId } = decoded;
  if (
    typeof startTime !== "string" ||
    typeof traceId !== "string" ||
    !isCanonicalIsoTimestamp(startTime) ||
    !isTraceId(traceId)
  ) {
    return null;
  }

  return { startTime, traceId };
}
