import { ValidationError } from "./errors";

/**
 * Small request-parsing helpers shared by every API module. Request data
 * arrives as `unknown`; these narrow it without casts.
 */

export type ParseResult<T> = { ok: true; value: T } | { ok: false; problem: string };

export const DEFAULT_LIST_LIMIT = 20;
export const MAX_LIST_LIMIT = 100;

// Canonical 8-4-4-4-12 form only. Postgres would also accept other
// spellings, but anything else is not an id this API ever hands out.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/** A plain JSON object: not null and not an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * `?limit=` for list endpoints. Values outside 1..MAX_LIST_LIMIT are
 * rejected rather than clamped, so a client never silently gets fewer
 * items than it asked for. A repeated parameter arrives as an array and is
 * rejected too.
 */
export function parseListLimit(value: unknown): number {
  if (value === undefined) {
    return DEFAULT_LIST_LIMIT;
  }

  if (typeof value === "string" && /^\d+$/.test(value)) {
    const limit = Number(value);
    if (limit >= 1 && limit <= MAX_LIST_LIMIT) {
      return limit;
    }
  }

  throw new ValidationError(`limit must be an integer from 1 to ${MAX_LIST_LIMIT}`);
}
