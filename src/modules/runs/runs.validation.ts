import { ValidationError } from "../../shared/errors";
import {
  isNonEmptyString,
  isRecord,
  isUuid,
  type ParseResult,
} from "../../shared/validation";
import type { JsonObject } from "../execution/types";
import { validateGraph } from "../graph/graph";
import type { GraphEdge, NodeId, PipelineGraph, PipelineNode } from "../graph/types";
import { RunNotFoundError, type RunId } from "./types";

export {
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  parseListLimit,
  type ParseResult,
} from "../../shared/validation";

/**
 * Parsing for the runs API. Request bodies arrive as `unknown`; nothing
 * reaches the service until its shape has been checked here, so a bad
 * request fails with a precise 400 instead of a 500 from deep inside the
 * graph algorithms or the database.
 */

/**
 * Run ids are UUIDs. Checking the format first turns a malformed id into
 * a 404 - from the client's point of view no such run exists - instead of
 * letting Postgres reject it with "invalid input syntax for type uuid",
 * which would surface as a 500.
 */
export function parseRunId(value: string): RunId {
  if (!isUuid(value)) {
    throw new RunNotFoundError(value);
  }

  return value;
}

function parseNode(value: unknown, index: number): ParseResult<PipelineNode> {
  const path = `graph.nodes[${index}]`;

  if (!isRecord(value)) {
    return { ok: false, problem: `${path} must be an object` };
  }

  const { id, type, config } = value;

  if (!isNonEmptyString(id)) {
    return { ok: false, problem: `${path}.id must be a non-empty string` };
  }

  if (!isNonEmptyString(type)) {
    return { ok: false, problem: `${path}.type must be a non-empty string` };
  }

  if (config !== undefined && !isRecord(config)) {
    return { ok: false, problem: `${path}.config must be a JSON object when present` };
  }

  // The value came out of JSON.parse (the request body or a JSONB
  // column), so every nested value in it is already JSON.
  const jsonConfig = (config ?? {}) as JsonObject;

  return { ok: true, value: { id, type, config: jsonConfig } };
}

function parseEdge(value: unknown, index: number): ParseResult<GraphEdge> {
  const path = `graph.edges[${index}]`;

  if (!isRecord(value)) {
    return { ok: false, problem: `${path} must be an object` };
  }

  const { from, to } = value;

  if (!isNonEmptyString(from) || !isNonEmptyString(to)) {
    return { ok: false, problem: `${path} must have non-empty string "from" and "to"` };
  }

  return { ok: true, value: { from, to } };
}

/**
 * Checks that `value` is a well-formed pipeline graph: every node and edge
 * has the right shape, and the graph passes validateGraph (unique ids,
 * known edge endpoints, no self-loops or cycles). Returns a normalized
 * copy with only known fields and `config` defaulted to `{}`, so that is
 * exactly what gets persisted.
 *
 * Returns the problem instead of throwing because callers classify it
 * differently: a bad graph in a request is a 400, a bad graph stored on
 * an old run being rerun is a 409.
 */
export function parsePipelineGraph(value: unknown): ParseResult<PipelineGraph> {
  if (!isRecord(value)) {
    return { ok: false, problem: "graph must be an object" };
  }

  if (!Array.isArray(value.nodes)) {
    return { ok: false, problem: "graph.nodes must be an array" };
  }

  if (!Array.isArray(value.edges)) {
    return { ok: false, problem: "graph.edges must be an array" };
  }

  const nodes: PipelineNode[] = [];
  for (const [index, rawNode] of value.nodes.entries()) {
    const node = parseNode(rawNode, index);
    if (!node.ok) {
      return node;
    }
    nodes.push(node.value);
  }

  const edges: GraphEdge[] = [];
  for (const [index, rawEdge] of value.edges.entries()) {
    const edge = parseEdge(rawEdge, index);
    if (!edge.ok) {
      return edge;
    }
    edges.push(edge.value);
  }

  const graph: PipelineGraph = { nodes, edges };

  try {
    validateGraph(graph);
  } catch (error) {
    // validateGraph throws only to describe a structurally invalid graph.
    return { ok: false, problem: error instanceof Error ? error.message : String(error) };
  }

  return { ok: true, value: graph };
}

/** Body of POST /runs: `{ graph }`. */
export function parseCreateRunBody(body: unknown): PipelineGraph {
  if (!isRecord(body)) {
    throw new ValidationError('Request body must be a JSON object with a "graph" field');
  }

  const graph = parsePipelineGraph(body.graph);
  if (!graph.ok) {
    throw new ValidationError(graph.problem);
  }

  return graph.value;
}

/** Body of POST /runs/:id/rerun: `{ nodeId }`. */
export function parseRerunBody(body: unknown): NodeId {
  if (!isRecord(body) || !isNonEmptyString(body.nodeId)) {
    throw new ValidationError(
      'Request body must be a JSON object with a non-empty string "nodeId"',
    );
  }

  return body.nodeId;
}
