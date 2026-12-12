import assert from "node:assert/strict";
import test from "node:test";

import type { NodeOutput } from "../src/modules/execution/types";
import type { PipelineGraph } from "../src/modules/graph/types";
import {
  buildNodeRunnerRegistry,
  createNodeTypeRegistry,
  findUnknownNodeTypes,
  UnknownNodeTypeError,
  type NodeTypeHandler,
  type NodeTypeHandlerInput,
} from "../src/modules/nodes/node-types";

const echoHandler: NodeTypeHandler = async ({ nodeId }) => `${nodeId}-output`;

// ---------------------------------------------------------------------
// Node-type registry
// ---------------------------------------------------------------------

test("a registered node type can be looked up and reports as present", () => {
  const registry = createNodeTypeRegistry();
  registry.registerNodeType("echo", echoHandler);

  assert.equal(registry.getNodeType("echo"), echoHandler);
  assert.equal(registry.hasNodeType("echo"), true);
  assert.equal(registry.hasNodeType("other"), false);
});

test("registering the same node type twice throws a clear error", () => {
  const registry = createNodeTypeRegistry();
  registry.registerNodeType("echo", echoHandler);

  assert.throws(
    () => registry.registerNodeType("echo", echoHandler),
    /Node type is already registered: "echo"/,
  );
});

test("registering an empty node type name throws", () => {
  const registry = createNodeTypeRegistry();

  assert.throws(
    () => registry.registerNodeType("", echoHandler),
    /Node type name must be a non-empty string/,
  );
});

test("looking up an unknown node type throws UnknownNodeTypeError naming it", () => {
  const registry = createNodeTypeRegistry();

  assert.throws(
    () => registry.getNodeType("llm"),
    (error: unknown) =>
      error instanceof UnknownNodeTypeError &&
      error.message === 'Unknown node type: "llm"' &&
      error.unknownTypes.length === 1 &&
      error.unknownTypes[0] === "llm",
  );
});

// ---------------------------------------------------------------------
// findUnknownNodeTypes / buildNodeRunnerRegistry
// ---------------------------------------------------------------------

test("findUnknownNodeTypes returns every distinct unknown type in first-seen order", () => {
  const registry = createNodeTypeRegistry();
  registry.registerNodeType("echo", echoHandler);
  const graph: PipelineGraph = {
    nodes: [
      { id: "A", type: "llm" },
      { id: "B", type: "echo" },
      { id: "C", type: "search" },
      { id: "D", type: "llm" },
    ],
    edges: [],
  };

  assert.deepEqual(findUnknownNodeTypes(graph, registry), ["llm", "search"]);
});

test("findUnknownNodeTypes returns an empty list when every type is registered", () => {
  const registry = createNodeTypeRegistry();
  registry.registerNodeType("echo", echoHandler);
  const graph: PipelineGraph = { nodes: [{ id: "A", type: "echo" }], edges: [] };

  assert.deepEqual(findUnknownNodeTypes(graph, registry), []);
});

test("buildNodeRunnerRegistry throws listing every unknown type, before any handler runs", () => {
  const handlerCalls: string[] = [];
  const registry = createNodeTypeRegistry();
  registry.registerNodeType("echo", async ({ nodeId }) => {
    handlerCalls.push(nodeId);
    return null;
  });
  const graph: PipelineGraph = {
    nodes: [
      { id: "A", type: "echo" },
      { id: "B", type: "llm" },
      { id: "C", type: "search" },
      { id: "D", type: "llm" },
    ],
    edges: [],
  };

  assert.throws(
    () => buildNodeRunnerRegistry(graph, registry),
    (error: unknown) =>
      error instanceof UnknownNodeTypeError &&
      error.message === 'Unknown node types: "llm", "search"' &&
      error.unknownTypes.join(",") === "llm,search",
  );
  assert.deepEqual(handlerCalls, []);
});

test("each per-node runner calls its type's handler with the node's own id, config and parent outputs", async () => {
  const handlerInputs: NodeTypeHandlerInput[] = [];
  const registry = createNodeTypeRegistry();
  registry.registerNodeType("record", async (input) => {
    handlerInputs.push(input);
    return `${input.nodeId}-output`;
  });
  const graph: PipelineGraph = {
    nodes: [
      { id: "A", type: "record", config: { label: "first" } },
      { id: "B", type: "record", config: { label: "second" } },
    ],
    edges: [{ from: "A", to: "B" }],
  };

  const runners = buildNodeRunnerRegistry(graph, registry);
  const parentOutputs: Record<string, NodeOutput> = { A: "A-output" };
  const output = await runners.getNodeRunner("B")({ nodeId: "B", parentOutputs });

  assert.equal(output, "B-output");
  assert.deepEqual(handlerInputs, [
    { nodeId: "B", config: { label: "second" }, parentOutputs: { A: "A-output" } },
  ]);
});

test("a node without config gets an empty config object", async () => {
  const handlerInputs: NodeTypeHandlerInput[] = [];
  const registry = createNodeTypeRegistry();
  registry.registerNodeType("record", async (input) => {
    handlerInputs.push(input);
    return null;
  });
  const graph: PipelineGraph = { nodes: [{ id: "A", type: "record" }], edges: [] };

  const runners = buildNodeRunnerRegistry(graph, registry);
  await runners.getNodeRunner("A")({ nodeId: "A", parentOutputs: {} });

  assert.deepEqual(handlerInputs[0]?.config, {});
});

test("the built runner registry rejects node ids outside the graph like the plain registry", () => {
  const registry = createNodeTypeRegistry();
  registry.registerNodeType("echo", echoHandler);
  const graph: PipelineGraph = { nodes: [{ id: "A", type: "echo" }], edges: [] };

  const runners = buildNodeRunnerRegistry(graph, registry);

  assert.throws(() => runners.getNodeRunner("Z"), /No node runner registered for node id: Z/);
});
