import { randomBytes } from "node:crypto";

export type RandomBytes = (size: number) => Uint8Array;

/** All-zero ids, which OpenTelemetry and the server treat as invalid. */
export const INVALID_TRACE_ID = "0".repeat(32);
export const INVALID_SPAN_ID = "0".repeat(16);

function randomHexId(byteLength: number, random: RandomBytes): string {
  // An all-zero id is invalid; with a working random source this loop
  // runs once (the odds of zeros are 2^-64 or less).
  for (;;) {
    const bytes = random(byteLength);
    if (bytes.some((byte) => byte !== 0)) {
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex");
    }
  }
}

/** 32 lowercase hex characters, never all zeros. */
export function newTraceId(random: RandomBytes = randomBytes): string {
  return randomHexId(16, random);
}

/** 16 lowercase hex characters, never all zeros. */
export function newSpanId(random: RandomBytes = randomBytes): string {
  return randomHexId(8, random);
}
