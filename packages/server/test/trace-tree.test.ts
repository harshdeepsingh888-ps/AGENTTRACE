import assert from "node:assert/strict";
import test from "node:test";

import { buildSpanTree } from "../src/modules/tracing/trace-tree";
import type { SpanNode, StoredSpan } from "../src/modules/tracing/types";

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";

/** A span starting `startSecond` seconds into 2026 and lasting `durationMs`. */
function span(
  spanId: string,
  parentSpanId: string | null,
  startSecond = 0,
  durationMs = 1000,
  sequence: number | null = null,
): StoredSpan {
  const start = Date.UTC(2026, 0, 1) + startSecond * 1000;
  return {
    traceId: TRACE_ID,
    spanId,
    parentSpanId,
    name: spanId,
    kind: "function",
    status: "ok",
    startTime: new Date(start).toISOString(),
    endTime: new Date(start + durationMs).toISOString(),
    sequence,
    error: null,
    model: null,
    provider: null,
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    costSource: null,
    costNote: null,
    attributes: {},
  };
}

/** spanId of each node with its children, for comparing tree shapes. */
function shape(nodes: SpanNode[]): unknown[] {
  return nodes.map((node) =>
    node.children.length === 0 ? node.spanId : { [node.spanId]: shape(node.children) },
  );
}

function countNodes(nodes: SpanNode[]): number {
  return nodes.reduce((total, node) => total + 1 + countNodes(node.children), 0);
}

test("an empty trace has no roots and no orphans", () => {
  assert.deepEqual(buildSpanTree([]), { roots: [], orphans: [] });
});

test("spans are nested under their parents whatever order they arrive in", () => {
  const spans = [
    span("tool", "agent", 2),
    span("http", "tool", 3),
    span("agent", null, 0, 10_000),
    span("llm", "agent", 1),
  ];

  const tree = buildSpanTree(spans);

  assert.deepEqual(shape(tree.roots), [{ agent: ["llm", { tool: ["http"] }] }]);
  assert.deepEqual(tree.orphans, []);
});

test("siblings and roots are ordered by startTime, then spanId", () => {
  const tree = buildSpanTree([
    span("c", "root", 5),
    span("b", "root", 5),
    span("a", "root", 9),
    span("d", "root", 1),
    span("root", null, 0),
    span("second-root", null, 0),
    span("early-root", null, -1),
  ]);

  assert.deepEqual(shape(tree.roots), [
    "early-root",
    { root: ["d", "b", "c", "a"] },
    "second-root",
  ]);
});

test("siblings that start in the same millisecond are ordered by sequence", () => {
  // Spans started by Promise.all share a millisecond; the SDK numbers
  // them in the order they started, and spanId (random) must not decide.
  const tree = buildSpanTree([
    span("root", null, 0, 10_000, 0),
    span("ff-third", "root", 1, 0, 3),
    span("aa-second", "root", 1, 0, 2),
    span("cc-first", "root", 1, 0, 1),
  ]);

  assert.deepEqual(shape(tree.roots), [{ root: ["cc-first", "aa-second", "ff-third"] }]);
});

test("startTime outranks sequence, and spans without one come last within a millisecond", () => {
  const tree = buildSpanTree([
    span("root", null, 0, 10_000),
    // Earlier start wins even with a higher sequence: sequences restart
    // per client, so they only break ties.
    span("late-low-seq", "root", 2, 0, 1),
    span("early-high-seq", "root", 1, 0, 99),
    span("a-no-seq", "root", 2, 0),
    span("z-seq", "root", 2, 0, 5),
    span("b-no-seq", "root", 2, 0),
  ]);

  assert.deepEqual(shape(tree.roots), [
    { root: ["early-high-seq", "late-low-seq", "z-seq", "a-no-seq", "b-no-seq"] },
  ]);
});

test("every node gets durationMs and the input fields pass through untouched", () => {
  const withInput: StoredSpan = { ...span("root", null, 0, 2500), input: null };
  const tree = buildSpanTree([withInput, span("child", "root", 1, 0)]);
  const [root] = tree.roots;

  assert.equal(root?.durationMs, 2500);
  assert.equal(root?.children[0]?.durationMs, 0);
  assert.equal(Object.prototype.hasOwnProperty.call(root, "input"), true);
  assert.equal(root?.input, null);
  assert.equal(Object.prototype.hasOwnProperty.call(root?.children[0], "input"), false);
});

test("a span whose parent has not arrived is an orphan, with its own subtree", () => {
  const tree = buildSpanTree([
    span("root", null, 0),
    span("late-child", "missing-1", 3),
    span("grandchild", "late-child", 4),
    span("early-orphan", "missing-2", 1),
  ]);

  assert.deepEqual(shape(tree.roots), ["root"]);
  assert.deepEqual(shape(tree.orphans), ["early-orphan", { "late-child": ["grandchild"] }]);
});

test("a trace without its root is all orphans, never dropped", () => {
  const tree = buildSpanTree([span("a", "root", 1), span("b", "root", 2), span("c", "a", 3)]);

  assert.deepEqual(tree.roots, []);
  assert.deepEqual(shape(tree.orphans), [{ a: ["c"] }, "b"]);
});

test("a parent cycle is cut at its earliest span, which becomes an orphan", () => {
  // x -> y -> z -> x is a cycle; w hangs below it and starts first.
  const spans = [
    span("w", "y", 0),
    span("y", "x", 2),
    span("z", "y", 3),
    span("x", "z", 1),
    span("root", null, 5),
  ];

  const tree = buildSpanTree(spans);

  assert.deepEqual(shape(tree.roots), ["root"]);
  assert.deepEqual(shape(tree.orphans), [{ x: [{ y: ["w", "z"] }] }]);
  assert.equal(countNodes(tree.roots) + countNodes(tree.orphans), spans.length);
  // Finite: the result serializes without hitting a circular reference.
  assert.doesNotThrow(() => JSON.stringify(tree));
});

test("a two-span cycle and a self-contained tree side by side", () => {
  const tree = buildSpanTree([span("p", "q", 1), span("q", "p", 2), span("solo", null, 0)]);

  assert.deepEqual(shape(tree.roots), ["solo"]);
  assert.deepEqual(shape(tree.orphans), [{ p: ["q"] }]);
});

test("a deep chain is built without recursion limits", () => {
  const depth = 50_000;
  const spans = Array.from({ length: depth }, (_, index) =>
    span(`s${index}`, index === 0 ? null : `s${index - 1}`, index),
  );

  const tree = buildSpanTree(spans.reverse());

  let node = tree.roots[0];
  let levels = 0;
  while (node !== undefined) {
    levels += 1;
    node = node.children[0];
  }
  assert.equal(levels, depth);
});

test("the input array is not modified", () => {
  const spans = [span("b", "a", 1), span("a", null, 0)];
  const before = JSON.stringify(spans);

  buildSpanTree(spans);

  assert.equal(JSON.stringify(spans), before);
});
