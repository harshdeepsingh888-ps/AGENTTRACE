import assert from "node:assert/strict";
import test from "node:test";

import { newSpanId, newTraceId } from "../src/ids";

test("trace ids are 32 and span ids 16 lowercase hex characters, and do not repeat", () => {
  const traceIds = new Set<string>();
  const spanIds = new Set<string>();
  for (let index = 0; index < 1000; index += 1) {
    const traceId = newTraceId();
    const spanId = newSpanId();
    assert.match(traceId, /^[0-9a-f]{32}$/);
    assert.match(spanId, /^[0-9a-f]{16}$/);
    traceIds.add(traceId);
    spanIds.add(spanId);
  }
  assert.equal(traceIds.size, 1000);
  assert.equal(spanIds.size, 1000);
});

test("an all-zero id is never returned: the generator draws again", () => {
  const draws: number[] = [];
  const zerosTwiceThenOne = (size: number) => {
    draws.push(size);
    const bytes = new Uint8Array(size);
    if (draws.length > 2) {
      bytes[size - 1] = 1;
    }
    return bytes;
  };

  assert.equal(newTraceId(zerosTwiceThenOne), `${"0".repeat(31)}1`);
  assert.deepEqual(draws, [16, 16, 16]);

  draws.length = 0;
  assert.equal(newSpanId(zerosTwiceThenOne), `${"0".repeat(15)}1`);
  assert.deepEqual(draws, [8, 8, 8]);
});
