import assert from "node:assert/strict";
import test from "node:test";

import { buildListTracesQuery, escapeLikePattern } from "../src/modules/tracing/tracing.repo";
import { NO_TRACE_FILTER } from "../src/modules/tracing/types";

const PROJECT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const AFTER = { startTime: "2026-01-01T00:00:00.000Z", traceId: "1".repeat(32) };

test("escapeLikePattern escapes %, _ and the escape character itself", () => {
  assert.equal(escapeLikePattern("plain text"), "plain text");
  assert.equal(escapeLikePattern("50%"), "50\\%");
  assert.equal(escapeLikePattern("a_b"), "a\\_b");
  assert.equal(escapeLikePattern("back\\slash"), "back\\\\slash");
  // Each character is escaped once, so an escaped sequence stays literal.
  assert.equal(escapeLikePattern("\\%"), "\\\\\\%");
  assert.equal(escapeLikePattern("%_\\"), "\\%\\_\\\\");
});

test("the unfiltered list query is the keyset query, with only bind parameters", () => {
  const first = buildListTracesQuery(PROJECT, { limit: 21, after: null, filter: NO_TRACE_FILTER });
  const next = buildListTracesQuery(PROJECT, { limit: 21, after: AFTER, filter: NO_TRACE_FILTER });

  assert.deepEqual(first.values, [PROJECT, 21]);
  assert.match(first.text, /WHERE project_id = \$1::uuid\s+ORDER BY started_at DESC, trace_id DESC\s+LIMIT \$2/);
  assert.deepEqual(next.values, [PROJECT, 21, AFTER.startTime, AFTER.traceId]);
  assert.match(next.text, /\(started_at, trace_id\) < \(\$3::timestamptz, \$4::text\)/);
});

test("filters become parameters; the user's text never enters the SQL", () => {
  const nasty = "x' OR 1=1; --%_\\";
  const query = buildListTracesQuery(PROJECT, {
    limit: 5,
    after: AFTER,
    filter: { status: "error", nameContains: nasty },
  });

  assert.deepEqual(query.values, [
    PROJECT,
    5,
    AFTER.startTime,
    AFTER.traceId,
    "error",
    "x' OR 1=1; --\\%\\_\\\\",
  ]);
  assert.equal(query.text.includes("OR 1=1"), false);
  assert.match(query.text, /status = \$5/);
  assert.match(query.text, /name ILIKE '%' \|\| \$6 \|\| '%' ESCAPE '\\'/);
});
