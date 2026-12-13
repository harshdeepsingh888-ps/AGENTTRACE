import { ValidationError } from "./errors";

/**
 * Small request-parsing helpers shared by every API module. Request data
 * arrives as `unknown`; these narrow it without casts.
 */

export const DEFAULT_LIST_LIMIT = 20;
export const MAX_LIST_LIMIT = 100;

/** A plain JSON object: not null and not an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
