import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test, { type TestContext } from "node:test";

import { createApp } from "../src/app";
import { executeGraph } from "../src/modules/execution/executor";
import { executeGraphFromNode } from "../src/modules/execution/partial-executor";
import { createDefaultNodeTypeRegistry } from "../src/modules/nodes/builtins";
import type { RunsRouterDeps } from "../src/modules/runs/runs.routes";
import {
  executeAndPersistRun,
  getRun,
  listRuns,
  rerunFromNode,
} from "../src/modules/runs/runs.service";
import type { PersistedRun, PersistedRunDetail } from "../src/modules/runs/types";
import {
  createInMemoryRunsRepository,
  type InMemoryRunsRepository,
} from "./helpers/in-memory-runs-repository";

// ---------------------------------------------------------------------
// Harness: the real app, validation and runs service, over real HTTP,
// with only the repository swapped for an in-memory one.
// ---------------------------------------------------------------------

interface ApiResponse {
  status: number;
  body: unknown;
}

interface TestApi {
  repository: InMemoryRunsRepository;
  request(method: string, path: string, body?: unknown): Promise<ApiResponse>;
  requestRaw(method: string, path: string, rawBody: string): Promise<ApiResponse>;
}

async function startApi(t: TestContext, overrides: Partial<RunsRouterDeps> = {}): Promise<TestApi> {
  const repository = createInMemoryRunsRepository();
  const deps: RunsRouterDeps = {
    executeAndPersistRun: (graph, registry) =>
      executeAndPersistRun(graph, registry, { executeGraph, repository }),
    rerunFromNode: (sourceRunId, nodeId, registry) =>
      rerunFromNode(sourceRunId, nodeId, registry, { executeGraphFromNode, repository }),
    getRun: (runId) => getRun(runId, { repository }),
    listRuns: (limit) => listRuns(limit, { repository }),
    nodeTypes: createDefaultNodeTypeRegistry(),
    ...overrides,
  };

  const server = createApp({ runs: deps }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    // fetch keeps connections alive; close them so the runner can exit.
    server.closeAllConnections();
    server.close();
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected the test server to listen on a TCP port");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  async function send(method: string, path: string, init: RequestInit): Promise<ApiResponse> {
    const response = await fetch(`${baseUrl}${path}`, { method, ...init });
    const text = await response.text();
    return { status: response.status, body: text.length === 0 ? null : JSON.parse(text) };
  }

  return {
    repository,
    request(method, path, body) {
      return body === undefined
        ? send(method, path, {})
        : send(method, path, {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
    },
    requestRaw(method, path, rawBody) {
      return send(method, path, {
        headers: { "content-type": "application/json" },
        body: rawBody,
      });
    },
  };
}

/**
 * Asserts the exact error envelope - `{ error: { code, message } }` and
 * nothing else, so no stack or internal field can slip through - and
 * returns the message.
 */
function expectError(response: ApiResponse, status: number, code: string): string {
  assert.equal(response.status, status, JSON.stringify(response.body));
  const body = response.body as { error: { code: unknown; message: unknown } };
  assert.deepEqual(Object.keys(body), ["error"]);
  assert.deepEqual(Object.keys(body.error).sort(), ["code", "message"]);
  assert.equal(body.error.code, code);
  assert.equal(typeof body.error.message, "string");
  return String(body.error.message);
}

function asRunDetail(response: ApiResponse): PersistedRunDetail {
  return response.body as PersistedRunDetail;
}

function outputsByNode(detail: PersistedRunDetail): Record<string, unknown> {
  return Object.fromEntries(detail.nodeResults.map((result) => [result.nodeId, result.output]));
}

function silenceConsoleError(t: TestContext): { calls: () => number } {
  const mock = t.mock.method(console, "error", () => {});
  return { calls: () => mock.mock.callCount() };
}

const promptGraph = {
  nodes: [
    { id: "question", type: "constant", config: { value: "What is a DAG?" } },
    { id: "prompt", type: "template", config: { template: "Answer: {{question}}" } },
    { id: "answer", type: "merge" },
  ],
  edges: [
    { from: "question", to: "prompt" },
    { from: "prompt", to: "answer" },
  ],
};

async function createPromptRun(api: TestApi): Promise<PersistedRunDetail> {
  const response = await api.request("POST", "/runs", { graph: promptGraph });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return asRunDetail(response);
}

// ---------------------------------------------------------------------
// General
// ---------------------------------------------------------------------

test("GET /health returns ok", async (t) => {
  const api = await startApi(t);

  const response = await api.request("GET", "/health");

  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { status: "ok" });
});

test("an unknown route returns a JSON 404", async (t) => {
  const api = await startApi(t);

  const message = expectError(await api.request("GET", "/nope"), 404, "NOT_FOUND");

  assert.equal(message, "No route for GET /nope");
});

// ---------------------------------------------------------------------
// POST /runs
// ---------------------------------------------------------------------

test("POST /runs executes the pipeline and returns 201 with the persisted run detail", async (t) => {
  const api = await startApi(t);

  const detail = await createPromptRun(api);

  assert.equal(detail.run.status, "success");
  assert.ok(detail.run.startedAt);
  assert.ok(detail.run.completedAt);
  // Persisted as normalized: config defaults to {} when absent.
  assert.deepEqual(detail.run.graph, {
    nodes: [
      { id: "question", type: "constant", config: { value: "What is a DAG?" } },
      { id: "prompt", type: "template", config: { template: "Answer: {{question}}" } },
      { id: "answer", type: "merge", config: {} },
    ],
    edges: promptGraph.edges,
  });
  assert.deepEqual(outputsByNode(detail), {
    question: "What is a DAG?",
    prompt: "Answer: What is a DAG?",
    answer: { prompt: "Answer: What is a DAG?" },
  });
  assert.equal(api.repository.createRunCalls(), 1);
});

test("POST /runs returns 201 with a failed run when a node fails", async (t) => {
  const api = await startApi(t);
  const graph = {
    nodes: [
      { id: "ok", type: "constant", config: { value: 1 } },
      { id: "boom", type: "fail", config: { message: "model timed out" } },
    ],
    edges: [{ from: "ok", to: "boom" }],
  };

  const response = await api.request("POST", "/runs", { graph });

  assert.equal(response.status, 201);
  const detail = asRunDetail(response);
  assert.equal(detail.run.status, "failed");
  assert.deepEqual(
    detail.nodeResults.map((result) => [result.nodeId, result.status, result.error?.message]),
    [
      ["ok", "success", undefined],
      ["boom", "failed", "model timed out"],
    ],
  );
});

test("POST /runs rejects a body that is not { graph } with 400 and creates no run", async (t) => {
  const api = await startApi(t);
  const cases: Array<[unknown, string]> = [
    [{}, "graph must be an object"],
    [{ graph: null }, "graph must be an object"],
    [{ graph: [] }, "graph must be an object"],
    [[1, 2], 'Request body must be a JSON object with a "graph" field'],
    [{ graph: { nodes: "A", edges: [] } }, "graph.nodes must be an array"],
    [{ graph: { nodes: [], edges: {} } }, "graph.edges must be an array"],
  ];

  for (const [body, expected] of cases) {
    const response = await api.request("POST", "/runs", body);
    assert.equal(expectError(response, 400, "VALIDATION_ERROR"), expected, JSON.stringify(body));
  }

  // No JSON content-type at all: express.json leaves the body undefined.
  const noBody = await api.request("POST", "/runs");
  expectError(noBody, 400, "VALIDATION_ERROR");

  assert.equal(api.repository.createRunCalls(), 0);
});

test("POST /runs rejects malformed nodes and edges with a 400 naming the field", async (t) => {
  const api = await startApi(t);
  const node = { id: "A", type: "constant", config: { value: 1 } };
  const cases: Array<[unknown[], unknown[], string]> = [
    [[null], [], "graph.nodes[0] must be an object"],
    [[node, { id: "B" }], [], "graph.nodes[1].type must be a non-empty string"],
    [[{ id: "B", type: "" }], [], "graph.nodes[0].type must be a non-empty string"],
    [[{ id: "", type: "merge" }], [], "graph.nodes[0].id must be a non-empty string"],
    [[{ id: 7, type: "merge" }], [], "graph.nodes[0].id must be a non-empty string"],
    [
      [{ id: "B", type: "merge", config: [1] }],
      [],
      "graph.nodes[0].config must be a JSON object when present",
    ],
    [
      [{ id: "B", type: "merge", config: null }],
      [],
      "graph.nodes[0].config must be a JSON object when present",
    ],
    [[node], ["A->B"], "graph.edges[0] must be an object"],
    [[node], [{ from: "A" }], 'graph.edges[0] must have non-empty string "from" and "to"'],
  ];

  for (const [nodes, edges, expected] of cases) {
    const response = await api.request("POST", "/runs", { graph: { nodes, edges } });
    assert.equal(expectError(response, 400, "VALIDATION_ERROR"), expected);
  }

  assert.equal(api.repository.createRunCalls(), 0);
});

test("POST /runs rejects a structurally invalid graph with 400 and creates no run", async (t) => {
  const api = await startApi(t);
  const a = { id: "A", type: "merge" };
  const b = { id: "B", type: "merge" };
  const cases: Array<[unknown, string]> = [
    [
      {
        nodes: [a, b],
        edges: [
          { from: "A", to: "B" },
          { from: "B", to: "A" },
        ],
      },
      "Graph contains a cycle",
    ],
    [{ nodes: [a, a], edges: [] }, "Duplicate node id: A"],
    [{ nodes: [a], edges: [{ from: "A", to: "Z" }] }, "Edge references unknown target node: Z"],
    [{ nodes: [a], edges: [{ from: "A", to: "A" }] }, "Self-referencing edge is not allowed: A"],
  ];

  for (const [graph, expected] of cases) {
    const response = await api.request("POST", "/runs", { graph });
    assert.equal(expectError(response, 400, "VALIDATION_ERROR"), expected);
  }

  assert.equal(api.repository.createRunCalls(), 0);
});

test("POST /runs rejects unknown node types with 400 listing every one, and creates no run", async (t) => {
  const api = await startApi(t);
  const graph = {
    nodes: [
      { id: "A", type: "llm" },
      { id: "B", type: "merge" },
      { id: "C", type: "search" },
      { id: "D", type: "llm" },
    ],
    edges: [],
  };

  const response = await api.request("POST", "/runs", { graph });

  assert.equal(
    expectError(response, 400, "VALIDATION_ERROR"),
    'Unknown node types: "llm", "search"',
  );
  assert.equal(api.repository.createRunCalls(), 0);
});

test("POST /runs with malformed JSON returns 400 MALFORMED_JSON and creates no run", async (t) => {
  const api = await startApi(t);

  const response = await api.requestRaw("POST", "/runs", '{ "graph": { nodes: [ }');

  assert.equal(expectError(response, 400, "MALFORMED_JSON"), "Request body is not valid JSON");
  assert.equal(api.repository.createRunCalls(), 0);
});

test("POST /runs returns a generic 500 on an unexpected failure without leaking details", async (t) => {
  const consoleError = silenceConsoleError(t);
  const api = await startApi(t, {
    executeAndPersistRun: async () => {
      throw new Error("connect ECONNREFUSED 10.0.0.5:5432 (user=agenttrace)");
    },
  });

  const response = await api.request("POST", "/runs", { graph: promptGraph });

  assert.equal(expectError(response, 500, "INTERNAL_ERROR"), "Internal server error");
  assert.equal(JSON.stringify(response.body).includes("ECONNREFUSED"), false);
  assert.equal(consoleError.calls(), 1);
});

// ---------------------------------------------------------------------
// GET /runs
// ---------------------------------------------------------------------

test("GET /runs lists runs newest first, as summaries without node results", async (t) => {
  const api = await startApi(t);
  const created: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    created.push((await createPromptRun(api)).run.id);
  }

  const response = await api.request("GET", "/runs");

  assert.equal(response.status, 200);
  const { runs } = response.body as { runs: PersistedRun[] };
  assert.deepEqual(
    runs.map((run) => run.id),
    [...created].reverse(),
  );
  for (const run of runs) {
    assert.equal(run.status, "success");
    assert.equal(Object.prototype.hasOwnProperty.call(run, "nodeResults"), false);
  }
});

test("GET /runs returns 20 runs by default and honors limit up to 100", async (t) => {
  const api = await startApi(t);
  const seeded: string[] = [];
  for (let i = 0; i < 25; i += 1) {
    seeded.push(await api.repository.seedRun({ status: "success", graph: promptGraph }));
  }

  const byDefault = await api.request("GET", "/runs");
  const atMax = await api.request("GET", "/runs?limit=100");
  const one = await api.request("GET", "/runs?limit=1");

  assert.equal((byDefault.body as { runs: PersistedRun[] }).runs.length, 20);
  assert.equal((atMax.body as { runs: PersistedRun[] }).runs.length, 25);
  assert.deepEqual(
    (one.body as { runs: PersistedRun[] }).runs.map((run) => run.id),
    [seeded[24]],
  );
});

test("GET /runs rejects an invalid limit with 400", async (t) => {
  let listCalls = 0;
  const api = await startApi(t, {
    listRuns: async () => {
      listCalls += 1;
      return [];
    },
  });
  const queries = [
    "limit=0",
    "limit=101",
    "limit=abc",
    "limit=1.5",
    "limit=-1",
    "limit=",
    "limit=1e2",
    "limit=%205",
    "limit=1&limit=2",
  ];

  for (const query of queries) {
    const response = await api.request("GET", `/runs?${query}`);
    assert.equal(
      expectError(response, 400, "VALIDATION_ERROR"),
      "limit must be an integer from 1 to 100",
      query,
    );
  }

  assert.equal(listCalls, 0);
});

// ---------------------------------------------------------------------
// GET /runs/:id
// ---------------------------------------------------------------------

test("GET /runs/:id returns 200 with the run detail", async (t) => {
  const api = await startApi(t);
  const created = await createPromptRun(api);

  const response = await api.request("GET", `/runs/${created.run.id}`);

  assert.equal(response.status, 200);
  assert.deepEqual(response.body, created);
});

test("GET /runs/:id returns 404 for a run that does not exist", async (t) => {
  const api = await startApi(t);
  const missingId = randomUUID();

  const response = await api.request("GET", `/runs/${missingId}`);

  assert.equal(expectError(response, 404, "NOT_FOUND"), `Run not found: ${missingId}`);
});

test("GET /runs/:id returns 404 for a malformed id without reaching the service", async (t) => {
  let getRunCalls = 0;
  const api = await startApi(t, {
    getRun: async () => {
      getRunCalls += 1;
      return null;
    },
  });
  const malformedIds = [
    "not-a-uuid",
    "123",
    randomUUID().replaceAll("-", ""),
    `${randomUUID()}x`,
    encodeURIComponent("'; DROP TABLE runs; --"),
  ];

  for (const id of malformedIds) {
    expectError(await api.request("GET", `/runs/${id}`), 404, "NOT_FOUND");
  }

  assert.equal(getRunCalls, 0);
});

test("GET /runs/:id returns a generic 500 when the service fails", async (t) => {
  silenceConsoleError(t);
  const api = await startApi(t, {
    getRun: async () => {
      throw new Error("relation \"runs\" does not exist");
    },
  });

  const response = await api.request("GET", `/runs/${randomUUID()}`);

  assert.equal(expectError(response, 500, "INTERNAL_ERROR"), "Internal server error");
});

// ---------------------------------------------------------------------
// POST /runs/:id/rerun
// ---------------------------------------------------------------------

test("POST /runs/:id/rerun returns 201 with a new run that re-executes only the target and its descendants", async (t) => {
  const api = await startApi(t);
  const source = await createPromptRun(api);

  const response = await api.request("POST", `/runs/${source.run.id}/rerun`, {
    nodeId: "prompt",
  });

  assert.equal(response.status, 201, JSON.stringify(response.body));
  const rerun = asRunDetail(response);
  assert.notEqual(rerun.run.id, source.run.id);
  assert.equal(rerun.run.status, "success");
  assert.deepEqual(rerun.run.graph, source.run.graph);
  assert.deepEqual(
    rerun.nodeResults.map((result) => result.nodeId),
    ["prompt", "answer"],
  );
  // "question" was not re-executed; its output came from the source run.
  assert.deepEqual(rerun.nodeResults[0]?.input.parentOutputs, { question: "What is a DAG?" });
  assert.equal(api.repository.createRunCalls(), 2);
});

test("POST /runs/:id/rerun returns 404 for a missing or malformed source run and creates no run", async (t) => {
  const api = await startApi(t);

  for (const id of [randomUUID(), "not-a-uuid"]) {
    const response = await api.request("POST", `/runs/${id}/rerun`, { nodeId: "prompt" });
    expectError(response, 404, "NOT_FOUND");
  }

  assert.equal(api.repository.createRunCalls(), 0);
});

test("POST /runs/:id/rerun without a valid nodeId returns 400 and creates no run", async (t) => {
  const api = await startApi(t);
  const source = await createPromptRun(api);

  for (const body of [{}, { nodeId: "" }, { nodeId: 5 }, undefined]) {
    const response = await api.request("POST", `/runs/${source.run.id}/rerun`, body);
    expectError(response, 400, "VALIDATION_ERROR");
  }

  assert.equal(api.repository.createRunCalls(), 1);
});

test("POST /runs/:id/rerun from a node not in the graph returns 409 and leaves no orphan run", async (t) => {
  const api = await startApi(t);
  const source = await createPromptRun(api);

  const response = await api.request("POST", `/runs/${source.run.id}/rerun`, { nodeId: "Z" });

  assert.equal(
    expectError(response, 409, "RERUN_PRECONDITION_FAILED"),
    "Graph does not contain node: Z",
  );
  assert.equal(api.repository.createRunCalls(), 1);
  const list = await api.request("GET", "/runs");
  assert.deepEqual(
    (list.body as { runs: PersistedRun[] }).runs.map((run) => run.id),
    [source.run.id],
  );
});

test("POST /runs/:id/rerun needing a cached output the source never produced returns 409 and leaves no orphan run", async (t) => {
  const api = await startApi(t);
  // B fails, so C (scheduled after B) never runs and has no output to reuse.
  const graph = {
    nodes: [
      { id: "A", type: "constant", config: { value: "a" } },
      { id: "B", type: "fail", config: { message: "B failed" } },
      { id: "C", type: "constant", config: { value: "c" } },
      { id: "D", type: "merge" },
    ],
    edges: [
      { from: "A", to: "B" },
      { from: "A", to: "C" },
      { from: "B", to: "D" },
      { from: "C", to: "D" },
    ],
  };
  const source = asRunDetail(await api.request("POST", "/runs", { graph }));
  assert.equal(source.run.status, "failed");

  const response = await api.request("POST", `/runs/${source.run.id}/rerun`, { nodeId: "B" });

  assert.equal(
    expectError(response, 409, "RERUN_PRECONDITION_FAILED"),
    'Missing cached output for parent "C" required by rerun node "D"',
  );
  assert.equal(api.repository.createRunCalls(), 1);
});

test("POST /runs/:id/rerun of a run that is still pending or running returns 409 and creates no run", async (t) => {
  const api = await startApi(t);

  for (const status of ["pending", "running"] as const) {
    const sourceId = await api.repository.seedRun({ status, graph: promptGraph });
    const callsBefore = api.repository.createRunCalls();

    const response = await api.request("POST", `/runs/${sourceId}/rerun`, { nodeId: "prompt" });

    assert.match(
      expectError(response, 409, "RERUN_PRECONDITION_FAILED"),
      new RegExp(`is still ${status}`),
    );
    assert.equal(api.repository.createRunCalls(), callsBefore);
  }
});

test("POST /runs/:id/rerun returns 409 listing node types that are no longer registered", async (t) => {
  const api = await startApi(t);
  const sourceId = await api.repository.seedRun({
    status: "success",
    graph: {
      nodes: [
        { id: "A", type: "legacy-llm", config: {} },
        { id: "B", type: "merge", config: {} },
        { id: "C", type: "old-search", config: {} },
      ],
      edges: [{ from: "A", to: "B" }],
    },
  });

  const response = await api.request("POST", `/runs/${sourceId}/rerun`, { nodeId: "B" });

  assert.equal(
    expectError(response, 409, "RERUN_PRECONDITION_FAILED"),
    `Run ${sourceId} cannot be rerun: Unknown node types: "legacy-llm", "old-search"`,
  );
  assert.equal(api.repository.createRunCalls(), 1);
});

test("POST /runs/:id/rerun of a run stored before node types existed returns 409", async (t) => {
  const api = await startApi(t);
  const sourceId = await api.repository.seedRun({
    status: "success",
    graph: { nodes: [{ id: "A" }], edges: [] },
  });

  const response = await api.request("POST", `/runs/${sourceId}/rerun`, { nodeId: "A" });

  assert.match(
    expectError(response, 409, "RERUN_PRECONDITION_FAILED"),
    /stored graph is invalid: graph\.nodes\[0\]\.type must be a non-empty string/,
  );
  assert.equal(api.repository.createRunCalls(), 1);
});

test("POST /runs/:id/rerun returns a generic 500 when the service fails unexpectedly", async (t) => {
  const consoleError = silenceConsoleError(t);
  const api = await startApi(t, {
    rerunFromNode: async () => {
      throw new Error("deadlock detected");
    },
  });
  const source = await createPromptRun(api);

  const response = await api.request("POST", `/runs/${source.run.id}/rerun`, {
    nodeId: "prompt",
  });

  assert.equal(expectError(response, 500, "INTERNAL_ERROR"), "Internal server error");
  assert.equal(consoleError.calls(), 1);
});
