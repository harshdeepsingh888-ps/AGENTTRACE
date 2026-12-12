/** 5 MiB: room for a batch of spans carrying full LLM prompts and responses. */
export const DEFAULT_INGEST_MAX_BODY_BYTES = 5 * 1024 * 1024;

/**
 * Reads INGEST_MAX_BODY_BYTES. A bad value stops the server at startup
 * rather than silently falling back to the default.
 */
export function parseIngestMaxBodyBytes(value: string | undefined): number {
  if (value === undefined || value.trim() === "") {
    return DEFAULT_INGEST_MAX_BODY_BYTES;
  }

  const bytes = Number(value);
  if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(bytes) || bytes < 1) {
    throw new Error(`Invalid INGEST_MAX_BODY_BYTES value: ${value} (expected a positive integer)`);
  }

  return bytes;
}
