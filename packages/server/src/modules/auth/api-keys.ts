import { createHash, randomBytes } from "node:crypto";

/**
 * API keys are "at_" followed by 32 random bytes in base64url (43 chars).
 *
 * Only a SHA-256 hash of the key is stored. A slow password hash such as
 * bcrypt exists to make guessing low-entropy human passwords expensive;
 * these keys carry 256 bits of randomness, so brute-forcing a leaked hash
 * is already infeasible and a slow hash would add nothing but per-request
 * latency. A fast, unsalted hash also lets the server find a key with one
 * indexed lookup on key_hash.
 */

export const API_KEY_PREFIX = "at_";
const API_KEY_RANDOM_BYTES = 32;
/** "at_" plus 8 characters: enough to tell keys apart in a listing. */
const DISPLAY_PREFIX_LENGTH = API_KEY_PREFIX.length + 8;

const API_KEY_PATTERN = /^at_[A-Za-z0-9_-]{43}$/;
const DISPLAY_PREFIX_PATTERN = /^at_[A-Za-z0-9_-]{8}$/;

/** Whether `value` is a key's display prefix, and not a whole key. */
export function isApiKeyPrefix(value: string): boolean {
  return DISPLAY_PREFIX_PATTERN.test(value);
}

export interface GeneratedApiKey {
  /** The full key. Shown to the user once and never stored. */
  key: string;
  keyHash: string;
  keyPrefix: string;
}

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/** Cheap shape check that spares the database lookups for junk tokens. */
export function isWellFormedApiKey(value: string): boolean {
  return API_KEY_PATTERN.test(value);
}

export function generateApiKey(
  random: (size: number) => Buffer = randomBytes,
): GeneratedApiKey {
  const key = `${API_KEY_PREFIX}${random(API_KEY_RANDOM_BYTES).toString("base64url")}`;

  return {
    key,
    keyHash: hashApiKey(key),
    keyPrefix: key.slice(0, DISPLAY_PREFIX_LENGTH),
  };
}

/**
 * The token from an `Authorization: Bearer <token>` header, or null when
 * the header is missing or uses another scheme. The scheme name is
 * case-insensitive (RFC 7235).
 */
export function parseBearerToken(header: string | undefined): string | null {
  if (header === undefined) {
    return null;
  }

  const match = /^Bearer[ ]+([^\s]+)[ ]*$/i.exec(header);
  return match === null ? null : match[1];
}
