import assert from "node:assert/strict";
import test from "node:test";

import {
  assertRerunPreconditions,
  executeGraphFromNode,
} from "../src/modules/execution/partial-executor";
import type { Graph } from "../src/modules/graph/types";
import { createNodeRunnerRegistry } from "../src/modules/nodes/registry";
import { RerunPreconditionError } from "../src/shared/errors";

const branchingGraph: Graph = {
  nodes: [{ id: "A" }, { id: "B" }, { id: "C" }, { id: "D" }],
  edges: [
    { from: "A", to: "B" },
    { from: "A", to: "C" },
    { from: "B", to: "D" },
    { from: "C", to: "D" },
  ],
};

function isPreconditionError(message: string): (error: unknown) => boolean {
  return (error) => error instanceof RerunPreconditionError && error.message === message;
}

test("assertRerunPreconditions passes when every needed parent output is cached", () => {
  assert.doesNotThrow(() => assertRerunPreconditions(branchingGraph, "B", { A: "a", C: "c" }));
});

test("assertRerunPreconditions counts falsy cached outputs as present", () => {
  assert.doesNotThrow(() => assertRerunPreconditions(branchingGraph, "B", { A: null, C: 0 }));
});

test("assertRerunPreconditions does not need cache for parents that re-execute", () => {
  // Rerunning from the root executes everything, so nothing is read from cache.
  assert.doesNotThrow(() => assertRerunPreconditions(branchingGraph, "A", {}));
});

test("assertRerunPreconditions rejects a target node that is not in the graph", () => {
  assert.throws(
    () => assertRerunPreconditions(branchingGraph, "Z", {}),
    isPreconditionError("Graph does not contain node: Z"),
  );
});

test("assertRerunPreconditions rejects a missing cached parent output", () => {
  assert.throws(
    () => assertRerunPreconditions(branchingGraph, "B", { A: "a" }),
    isPreconditionError('Missing cached output for parent "C" required by rerun node "D"'),
  );
});

test("executeGraphFromNode rejects with the same precondition error before running any node", async () => {
  const calls: string[] = [];
  const registry = createNodeRunnerRegistry();
  for (const node of branchingGraph.nodes) {
    registry.registerNodeRunner(node.id, async () => {
      calls.push(node.id);
      return node.id;
    });
  }

  await assert.rejects(
    () => executeGraphFromNode(branchingGraph, "B", registry, { A: "a" }),
    isPreconditionError('Missing cached output for parent "C" required by rerun node "D"'),
  );
  assert.deepEqual(calls, []);
});
