import { createHash } from "node:crypto";

import { isRecord } from "../../shared/validation";
import { isTraceId } from "./span-validation";
import { NO_TRACE_FILTER, type TraceCursor, type TraceFilter } from "./types";

/**
 * Opaque cursors for GET /v1/traces: base64url of a small versioned JSON
 * object. Opaque so clients cannot depend on the format, which can then
 * change; versioned so an old cursor fails cleanly instead of being misread.
 * A cursor is a position, not a secret or a permission: every query is
 * still scoped to the API key's project.
 *
 * A cursor also carries a short hash of the filter (status, q, replayOf) of the
 * list it came from. A position from one filtered list means nothing in
 * another, so the controller rejects a cursor used with a different filter
 * instead of silently returning a page with gaps. The hash keeps the
 * cursor short however long q is; it is a consistency check, not a
 * security measure.
 */

const CURSOR_VERSION = 2;
/** Version 1 had no filter hash; it was only ever issued for the unfiltered list. */
const LEGACY_CURSOR_VERSION = 1;

// Exactly what Date#toISOString produces for years 0000-9999. Stored
// timestamps have millisecond precision, so this round-trips exactly.
const ISO_MS_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** Generous bound on a cursor's length, so junk input is not decoded. */
const MAX_CURSOR_LENGTH = 256;
/** 16 base64url characters: 96 bits of the SHA-256. */
const FILTER_KEY_PATTERN = /^[A-Za-z0-9_-]{16}$/;

export interface DecodedCursor {
  position: TraceCursor;
  /** traceFilterKey() of the filter the cursor was issued for. */
  filterKey: string;
}

/**
 * A short, stable fingerprint of a filter, compared by the controller.
 * replayOf joins the key only when set, so cursors issued before it
 * existed still match the list they came from.
 */
export function traceFilterKey(filter: TraceFilter): string {
  const replayOf = filter.replayOf ?? null;
  const parts =
    replayOf === null
      ? [filter.status, filter.nameContains]
      : [filter.status, filter.nameContains, replayOf];
  return createHash("sha256")
    .update(JSON.stringify(parts), "utf8")
    .digest("base64url")
    .slice(0, 16);
}

export function encodeCursor(position: TraceCursor, filter: TraceFilter = NO_TRACE_FILTER): string {
  return Buffer.from(
    JSON.stringify({
      v: CURSOR_VERSION,
      t: position.startTime,
      id: position.traceId,
      f: traceFilterKey(filter),
    }),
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

/**
 * The cursor's position and filter key, or null if it is malformed,
 * tampered with or from an unknown version.
 */
export function decodeCursor(value: string): DecodedCursor | null {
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

  if (!isRecord(decoded)) {
    return null;
  }

  let filterKey: string;
  if (decoded.v === CURSOR_VERSION) {
    if (typeof decoded.f !== "string" || !FILTER_KEY_PATTERN.test(decoded.f)) {
      return null;
    }
    filterKey = decoded.f;
  } else if (decoded.v === LEGACY_CURSOR_VERSION) {
    // Keeps clients that were paging when the server was upgraded working.
    filterKey = traceFilterKey(NO_TRACE_FILTER);
  } else {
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

  return { position: { startTime, traceId }, filterKey };
}
