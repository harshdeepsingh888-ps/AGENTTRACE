import type { JsonObject, NodeOutput } from "../execution/types";
import type { NodeId, PipelineGraph } from "../graph/types";
import { createNodeRunnerRegistry, type NodeRunnerRegistry } from "./registry";

export interface NodeTypeHandlerInput {
  nodeId: NodeId;
  /** The node's own config, already defaulted to `{}` when absent. */
  config: JsonObject;
  parentOutputs: Record<NodeId, NodeOutput>;
}

/**
 * What a node of a given type does. One handler serves every node of its
 * type; per-node behavior comes only from `config` and `parentOutputs`.
 */
export type NodeTypeHandler = (input: NodeTypeHandlerInput) => Promise<NodeOutput>;

export interface NodeTypeRegistry {
  registerNodeType(type: string, handler: NodeTypeHandler): void;
  getNodeType(type: string): NodeTypeHandler;
  hasNodeType(type: string): boolean;
}

export function describeUnknownNodeTypes(types: readonly string[]): string {
  const label = types.length === 1 ? "Unknown node type" : "Unknown node types";
  return `${label}: ${types.map((type) => JSON.stringify(type)).join(", ")}`;
}

/**
 * Carries the full list of unknown types (not just the first one found) so
 * a client fixing a graph sees every problem in a single round trip.
 */
export class UnknownNodeTypeError extends Error {
  readonly unknownTypes: readonly string[];

  constructor(unknownTypes: readonly string[]) {
    super(describeUnknownNodeTypes(unknownTypes));
    this.name = "UnknownNodeTypeError";
    this.unknownTypes = unknownTypes;
  }
}

export function createNodeTypeRegistry(): NodeTypeRegistry {
  const handlers = new Map<string, NodeTypeHandler>();

  return {
    registerNodeType(type: string, handler: NodeTypeHandler): void {
      if (type.length === 0) {
        throw new Error("Node type name must be a non-empty string");
      }

      if (handlers.has(type)) {
        throw new Error(`Node type is already registered: ${JSON.stringify(type)}`);
      }

      handlers.set(type, handler);
    },

    getNodeType(type: string): NodeTypeHandler {
      const handler = handlers.get(type);
      if (handler === undefined) {
        throw new UnknownNodeTypeError([type]);
      }

      return handler;
    },

    hasNodeType(type: string): boolean {
      return handlers.has(type);
    },
  };
}

/**
 * Every distinct type used in `graph` that `nodeTypes` has no handler for,
 * in order of first appearance. Pure, so callers can decide what an
 * unknown type means for them (a bad request when creating a run, a
 * failed precondition when rerunning an old one).
 */
export function findUnknownNodeTypes(
  graph: PipelineGraph,
  nodeTypes: NodeTypeRegistry,
): string[] {
  const unknownTypes = new Set<string>();

  for (const node of graph.nodes) {
    if (!nodeTypes.hasNodeType(node.type)) {
      unknownTypes.add(node.type);
    }
  }

  return [...unknownTypes];
}

/**
 * Adapts a typed pipeline to the executors' existing per-node-id runner
 * registry, so executeGraph and executeGraphFromNode run pipelines without
 * knowing node types exist. Each runner closes over its node's handler and
 * config.
 *
 * Every type is resolved up front, before this returns: a graph with an
 * unknown type is rejected here, before any node runs, instead of failing
 * midway through execution after earlier nodes have already done work.
 */
export function buildNodeRunnerRegistry(
  graph: PipelineGraph,
  nodeTypes: NodeTypeRegistry,
): NodeRunnerRegistry {
  const unknownTypes = findUnknownNodeTypes(graph, nodeTypes);
  if (unknownTypes.length > 0) {
    throw new UnknownNodeTypeError(unknownTypes);
  }

  const runners = createNodeRunnerRegistry();

  for (const node of graph.nodes) {
    const handler = nodeTypes.getNodeType(node.type);
    const config = node.config ?? {};

    runners.registerNodeRunner(node.id, (input) =>
      handler({ nodeId: input.nodeId, config, parentOutputs: input.parentOutputs }),
    );
  }

  return runners;
}
