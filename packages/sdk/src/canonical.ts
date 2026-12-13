import { createHash } from "node:crypto";

import type { JsonValue } from "./types";

/** Text is hashed in pieces of about this many characters. */
const CHUNK_LENGTH = 64 * 1024;

/**
 * Writes `value` as canonical JSON: object keys sorted (by UTF-16 code
 * units, as Array.prototype.sort does), no whitespace, and numbers and
 * strings exactly as JSON.stringify writes them. Two values that are the
 * same JSON give the same text, whatever order their keys were in: a
 * PostgreSQL JSONB column hands keys back in an order of its own.
 */
function writeCanonical(value: JsonValue, write: (text: string) => void): void {
  if (value === null || typeof value !== "object") {
    write(JSON.stringify(value));
    return;
  }
  if (Array.isArray(value)) {
    write("[");
    value.forEach((item, index) => {
      if (index > 0) {
        write(",");
      }
      writeCanonical(item, write);
    });
    write("]");
    return;
  }
  write("{");
  Object.keys(value)
    .sort()
    .forEach((key, index) => {
      if (index > 0) {
        write(",");
      }
      write(JSON.stringify(key));
      write(":");
      writeCanonical(value[key] ?? null, write);
    });
  write("}");
}

/**
 * SHA-256 (lowercase hex) of `value` as canonical JSON. Streams into the
 * hash, so a large value is not turned into one large string first.
 */
export function canonicalSha256(value: JsonValue): string {
  const hash = createHash("sha256");
  let pending = "";
  writeCanonical(value, (text) => {
    pending += text;
    if (pending.length >= CHUNK_LENGTH) {
      hash.update(pending, "utf8");
      pending = "";
    }
  });
  hash.update(pending, "utf8");
  return hash.digest("hex");
}

/** `value` as canonical JSON text. */
export function canonicalJson(value: JsonValue): string {
  let text = "";
  writeCanonical(value, (piece) => {
    text += piece;
  });
  return text;
}
