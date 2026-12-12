import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_INGEST_MAX_BODY_BYTES, parseIngestMaxBodyBytes } from "../src/config/limits";

test("INGEST_MAX_BODY_BYTES defaults to 5 MiB when unset or blank", () => {
  assert.equal(DEFAULT_INGEST_MAX_BODY_BYTES, 5_242_880);
  assert.equal(parseIngestMaxBodyBytes(undefined), DEFAULT_INGEST_MAX_BODY_BYTES);
  assert.equal(parseIngestMaxBodyBytes("  "), DEFAULT_INGEST_MAX_BODY_BYTES);
});

test("INGEST_MAX_BODY_BYTES accepts a positive integer", () => {
  assert.equal(parseIngestMaxBodyBytes("1048576"), 1_048_576);
  assert.equal(parseIngestMaxBodyBytes(" 1024 "), 1024);
});

test("an invalid INGEST_MAX_BODY_BYTES stops startup instead of falling back", () => {
  for (const value of ["0", "-1", "1.5", "5mb", "1e6", "99999999999999999999"]) {
    assert.throws(() => parseIngestMaxBodyBytes(value), /Invalid INGEST_MAX_BODY_BYTES/, value);
  }
});
