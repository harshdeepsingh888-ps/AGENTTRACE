import type { JsonObject } from "../execution/types";

export type NodeId = string;

export interface GraphNode {
  id: NodeId;
}

export interface GraphEdge {
  from: NodeId;
  to: NodeId;
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

/**
 * A node as an API client describes it: what it does (`type`) and how
 * (`config`). This extends GraphNode instead of changing it so graph.ts
 * stays purely structural - its algorithms only ever need ids and edges -
 * and plain `{ id }` graphs keep working everywhere they already do.
 */
export interface PipelineNode extends GraphNode {
  /** Name of a handler in the node-type registry; never empty. */
  type: string;
  /** Type-specific settings. Absent means `{}`. */
  config?: JsonObject;
}

/**
 * A Graph whose nodes all carry a type. Assignable to Graph, so every
 * structural algorithm and both executors accept it unchanged.
 */
export interface PipelineGraph extends Graph {
  nodes: PipelineNode[];
}
