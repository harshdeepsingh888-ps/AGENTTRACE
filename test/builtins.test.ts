import assert from "node:assert/strict";
import test from "node:test";

import { executeGraph } from "../src/modules/execution/executor";
import { executeGraphFromNode } from "../src/modules/execution/partial-executor";
import type { JsonObject, NodeOutput } from "../src/modules/execution/types";
import type { PipelineGraph } from "../src/modules/graph/types";
import { createDefaultNodeTypeRegistry, NodeConfigError } from "../src/modules/nodes/builtins";
import { buildNodeRunnerRegistry } from "../src/modules/nodes/node-types";

function runBuiltin(
  type: string,
  config: JsonObject,
  parentOutputs: Record<string, NodeOutput> = {},
): Promise<NodeOutput> {
  const handler = createDefaultNodeTypeRegistry().getNodeType(type);
  return handler({ nodeId: "N", config, parentOutputs });
}

function isConfigError(pattern: RegExp): (error: unknown) => boolean {
  return (error) => error instanceof NodeConfigError && pattern.test(error.message);
}

test("the default registry provides constant, merge, template and fail", () => {
  const registry = createDefaultNodeTypeRegistry();

  for (const type of ["constant", "merge", "template", "fail"]) {
    assert.equal(registry.hasNodeType(type), true, type);
  }
});

// ---------------------------------------------------------------------
// constant
// ---------------------------------------------------------------------

test("constant returns config.value", async () => {
  assert.deepEqual(await runBuiltin("constant", { value: { greeting: "hi" } }), {
    greeting: "hi",
  });
});

test("constant returns falsy values (null, false, 0, \"\") as-is", async () => {
  for (const value of [null, false, 0, ""]) {
    assert.equal(await runBuiltin("constant", { value }), value);
  }
});

test("constant without config.value fails with a config error", async () => {
  await assert.rejects(
    () => runBuiltin("constant", {}),
    isConfigError(/node "N" \(type "constant"\): config.value is required/),
  );
});

test("constant with an unexpected config key fails with a config error", async () => {
  await assert.rejects(
    () => runBuiltin("constant", { value: 1, vaule: 2 }),
    isConfigError(/unexpected key\(s\) vaule \(allowed: value\)/),
  );
});

// ---------------------------------------------------------------------
// merge
// ---------------------------------------------------------------------

test("merge returns the parent outputs keyed by parent id", async () => {
  const parentOutputs = { A: "a", B: { n: 1 }, C: null };

  assert.deepEqual(await runBuiltin("merge", {}, parentOutputs), parentOutputs);
});

test("merge with no parents returns an empty object", async () => {
  assert.deepEqual(await runBuiltin("merge", {}), {});
});

test("merge rejects any config key", async () => {
  await assert.rejects(
    () => runBuiltin("merge", { strategy: "deep" }),
    isConfigError(/unexpected key\(s\) strategy \(allowed: none\)/),
  );
});

// ---------------------------------------------------------------------
// template
// ---------------------------------------------------------------------

test("template inserts string parent outputs as-is", async () => {
  const output = await runBuiltin(
    "template",
    { template: "Q: {{question}} / C: {{context}}" },
    { question: "why?", context: "because" },
  );

  assert.equal(output, "Q: why? / C: because");
});

test("template inserts non-string parent outputs as JSON", async () => {
  const output = await runBuiltin(
    "template",
    { template: "{{n}} {{obj}} {{nil}} {{flag}} {{list}}" },
    { n: 42, obj: { a: 1 }, nil: null, flag: false, list: [1, "x"] },
  );

  assert.equal(output, '42 {"a":1} null false [1,"x"]');
});

test("template inserts an empty-string parent output and repeats placeholders", async () => {
  const output = await runBuiltin("template", { template: "[{{A}}]{{ A }}[{{A}}]" }, { A: "" });

  assert.equal(output, "[][]");
});

test("template inserts $-sequences in parent outputs literally", async () => {
  const output = await runBuiltin("template", { template: "cost: {{A}}" }, { A: "$& $1 $$" });

  assert.equal(output, "cost: $& $1 $$");
});

test("template with a placeholder that is not a direct parent fails with a config error", async () => {
  await assert.rejects(
    () => runBuiltin("template", { template: "{{A}} {{Z}}" }, { A: "a" }),
    isConfigError(/placeholder \{\{Z\}\} does not name a direct parent \(parents: A\)/),
  );
});

test("template without a string config.template fails with a config error", async () => {
  const badConfigs: JsonObject[] = [{}, { template: 42 }, { template: null }];
  for (const config of badConfigs) {
    await assert.rejects(
      () => runBuiltin("template", config),
      isConfigError(/config.template must be a string/),
    );
  }
});

// ---------------------------------------------------------------------
// fail
// ---------------------------------------------------------------------

test("fail throws a plain Error with config.message", async () => {
  await assert.rejects(
    () => runBuiltin("fail", { message: "model timed out" }),
    (error: unknown) =>
      error instanceof Error &&
      !(error instanceof NodeConfigError) &&
      error.message === "model timed out",
  );
});

test("fail without a non-empty string message fails with a config error", async () => {
  const badConfigs: JsonObject[] = [{}, { message: "" }, { message: 7 }];
  for (const config of badConfigs) {
    await assert.rejects(
      () => runBuiltin("fail", config),
      isConfigError(/config.message must be a non-empty string/),
    );
  }
});

// ---------------------------------------------------------------------
// End to end through the unchanged executors
// ---------------------------------------------------------------------

const promptGraph: PipelineGraph = {
  nodes: [
    { id: "question", type: "constant", config: { value: "What is a DAG?" } },
    { id: "context", type: "constant", config: { value: { source: "docs", score: 0.9 } } },
    { id: "prompt", type: "template", config: { template: "{{question}} using {{context}}" } },
    { id: "bundle", type: "merge" },
  ],
  edges: [
    { from: "question", to: "prompt" },
    { from: "context", to: "prompt" },
    { from: "prompt", to: "bundle" },
    { from: "question", to: "bundle" },
  ],
};

test("executeGraph runs a pipeline of built-in types through the adapted registry", async () => {
  const runners = buildNodeRunnerRegistry(promptGraph, createDefaultNodeTypeRegistry());

  const result = await executeGraph(promptGraph, runners);

  assert.equal(result.status, "success");
  const outputs = Object.fromEntries(
    result.nodeResults.map((r) => [r.nodeId, r.status === "success" ? r.output : undefined]),
  );
  assert.deepEqual(outputs, {
    question: "What is a DAG?",
    context: { source: "docs", score: 0.9 },
    prompt: 'What is a DAG? using {"source":"docs","score":0.9}',
    bundle: {
      question: "What is a DAG?",
      prompt: 'What is a DAG? using {"source":"docs","score":0.9}',
    },
  });
});

test("executeGraphFromNode reruns built-in types using cached parent outputs", async () => {
  const runners = buildNodeRunnerRegistry(promptGraph, createDefaultNodeTypeRegistry());

  const result = await executeGraphFromNode(promptGraph, "prompt", runners, {
    question: "cached question",
    context: "cached context",
  });

  assert.equal(result.status, "success");
  assert.deepEqual(result.executionOrder, ["prompt", "bundle"]);
  const prompt = result.nodeResults.find((r) => r.nodeId === "prompt");
  assert.equal(
    prompt?.status === "success" ? prompt.output : undefined,
    "cached question using cached context",
  );
});

test("a fail node and a misconfigured node both become failed node results, not thrown errors", async () => {
  const graph: PipelineGraph = {
    nodes: [
      { id: "ok", type: "constant", config: { value: 1 } },
      { id: "boom", type: "fail", config: { message: "deliberate failure" } },
    ],
    edges: [{ from: "ok", to: "boom" }],
  };
  const misconfigured: PipelineGraph = {
    nodes: [{ id: "bad", type: "constant", config: {} }],
    edges: [],
  };
  const registry = createDefaultNodeTypeRegistry();

  const failed = await executeGraph(graph, buildNodeRunnerRegistry(graph, registry));
  const invalid = await executeGraph(
    misconfigured,
    buildNodeRunnerRegistry(misconfigured, registry),
  );

  assert.equal(failed.status, "failed");
  const boom = failed.nodeResults[1];
  assert.deepEqual(boom?.status === "failed" ? boom.error : undefined, {
    name: "Error",
    message: "deliberate failure",
  });

  assert.equal(invalid.status, "failed");
  const bad = invalid.nodeResults[0];
  assert.equal(bad?.status === "failed" ? bad.error.name : undefined, "NodeConfigError");
});
