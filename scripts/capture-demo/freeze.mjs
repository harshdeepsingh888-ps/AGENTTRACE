// Preloaded (node --import) into the example agent's processes by
// scripts/capture-demo.mjs, so that two captures record the same traces:
//
// - Date.now() returns CAPTURE_CLOCK_START, always. The SDK reads the wall
//   clock once per trace, so the trace starts exactly at that time.
// - performance.now(), which the SDK times spans with, moves only when the
//   agent sleeps (node:timers/promises), by the time it asked to sleep. A
//   span then lasts exactly as long as the sleeps in it: the example's fake
//   LLM call 30 ms, its tool calls 20 ms, a step served from the recording
//   0 ms. Real durations vary by a few ms from run to run.
// - crypto.randomBytes() is seeded with CAPTURE_SEED, so trace and span IDs
//   are the same on every capture.
//
// The agent still really sleeps, and the SDK's own timers (flush, retry)
// are untouched. Only the capture script loads this, and only into the
// example agent, never into the server.
import { createHash } from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";

const require = createRequire(import.meta.url);

const clockStart = Date.parse(process.env.CAPTURE_CLOCK_START ?? "");
if (!Number.isFinite(clockStart)) {
  throw new Error("freeze.mjs: CAPTURE_CLOCK_START must be an ISO date");
}
Date.now = () => clockStart;

let monotonicMs = 0;
Object.defineProperty(performance, "now", { value: () => monotonicMs, configurable: true, writable: true });
const timers = require("node:timers/promises");
const realSleep = timers.setTimeout;
timers.setTimeout = async (delay, ...rest) => {
  const value = await realSleep(delay, ...rest);
  monotonicMs += Math.max(1, Number(delay) || 0);
  return value;
};

const seed = process.env.CAPTURE_SEED ?? "";
if (seed === "") {
  throw new Error("freeze.mjs: CAPTURE_SEED must be set");
}
let counter = 0;
/** Bytes from SHA-256 of the seed and a counter: deterministic, never all zeros in practice. */
function seededBytes(size) {
  const out = Buffer.alloc(size);
  for (let filled = 0; filled < size; ) {
    const block = createHash("sha256").update(`${seed}:${counter}`).digest();
    counter += 1;
    filled += block.copy(out, filled);
  }
  return out;
}

const crypto = require("node:crypto");
crypto.randomBytes = (size, callback) => {
  const bytes = seededBytes(size);
  if (typeof callback === "function") {
    process.nextTick(callback, null, bytes);
    return undefined;
  }
  return bytes;
};
// ESM imports of node:crypto (the SDK's `import { randomBytes }`) and of
// node:timers/promises (the example's `import { setTimeout as sleep }`) see
// the changes too.
syncBuiltinESMExports();
