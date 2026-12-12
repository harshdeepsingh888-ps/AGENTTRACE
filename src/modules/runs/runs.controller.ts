import type { Request, Response } from "express";

import { RerunPreconditionError, ValidationError } from "../../shared/errors";
import type { NodeId, PipelineGraph } from "../graph/types";
import {
  buildNodeRunnerRegistry,
  describeUnknownNodeTypes,
  findUnknownNodeTypes,
  type NodeTypeRegistry,
} from "../nodes/node-types";
import type { NodeRunnerRegistry } from "../nodes/registry";
import { RunNotFoundError, type PersistedRun, type PersistedRunDetail, type RunId } from "./types";
import {
  parseCreateRunBody,
  parseListLimit,
  parsePipelineGraph,
  parseRerunBody,
  parseRunId,
} from "./runs.validation";

/**
 * Everything the runs API needs, injected so tests can run it against
 * fakes or against the real service with an in-memory repository, and so
 * building the app never opens a database connection. server.ts passes
 * the real service functions.
 */
export interface RunsControllerDeps {
  executeAndPersistRun: (graph: PipelineGraph, registry: NodeRunnerRegistry) => Promise<RunId>;
  rerunFromNode: (
    sourceRunId: RunId,
    targetNodeId: NodeId,
    registry: NodeRunnerRegistry,
  ) => Promise<RunId>;
  getRun: (runId: RunId) => Promise<PersistedRunDetail | null>;
  listRuns: (limit: number) => Promise<PersistedRun[]>;
  nodeTypes: NodeTypeRegistry;
}

type RunParams = { id: string };

// Express 5 forwards a rejected promise from an async handler to the error
// middleware, so these handlers just throw; there is no try/catch/next.
export function createRunsController(deps: RunsControllerDeps) {
  async function loadRun(runId: RunId): Promise<PersistedRunDetail> {
    const detail = await deps.getRun(runId);
    if (detail === null) {
      throw new RunNotFoundError(runId);
    }

    return detail;
  }

  /**
   * Reads back a run this request just created. Not finding it is a server
   * fault, not a missing resource, so it must surface as a 500 rather than
   * a 404 from loadRun.
   */
  async function loadCreatedRun(runId: RunId): Promise<PersistedRunDetail> {
    const detail = await deps.getRun(runId);
    if (detail === null) {
      throw new Error(`Run ${runId} was created but could not be read back`);
    }

    return detail;
  }

  return {
    /**
     * POST /runs. Every check that can reject the request (body shape,
     * graph structure, node types) runs before executeAndPersistRun, so a
     * bad request never creates a run row.
     *
     * Execution is synchronous for now: the response is sent only after
     * the whole pipeline has run and been persisted, so a slow pipeline
     * holds the request open for its full duration. A run that fails at a
     * node is still a successfully created run (201, status "failed").
     */
    async createRun(request: Request, response: Response): Promise<void> {
      const graph = parseCreateRunBody(request.body);

      const unknownTypes = findUnknownNodeTypes(graph, deps.nodeTypes);
      if (unknownTypes.length > 0) {
        throw new ValidationError(describeUnknownNodeTypes(unknownTypes));
      }

      const runners = buildNodeRunnerRegistry(graph, deps.nodeTypes);
      const runId = await deps.executeAndPersistRun(graph, runners);

      response.status(201).json(await loadCreatedRun(runId));
    },

    /** GET /runs?limit=N. Newest first, without node results. */
    async listRuns(request: Request, response: Response): Promise<void> {
      const limit = parseListLimit(request.query.limit);
      const runs = await deps.listRuns(limit);

      response.status(200).json({ runs });
    },

    /** GET /runs/:id. */
    async getRun(request: Request<RunParams>, response: Response): Promise<void> {
      const runId = parseRunId(request.params.id);

      response.status(200).json(await loadRun(runId));
    },

    /**
     * POST /runs/:id/rerun with `{ nodeId }`. Synchronous like createRun.
     *
     * Checks the source run's stored graph and node types here, and leaves
     * the rest (source still in progress, target not in the graph, missing
     * cached output) to rerunFromNode, which checks them before it creates
     * the new run. The service reads the source run a second time; that is
     * safe because a run's graph never changes and its status only moves
     * forward.
     */
    async rerun(request: Request<RunParams>, response: Response): Promise<void> {
      const sourceRunId = parseRunId(request.params.id);
      const targetNodeId = parseRerunBody(request.body);
      const source = await loadRun(sourceRunId);

      // The stored graph is re-checked rather than trusted: a row written
      // before node types existed has nodes without a `type`.
      const graph = parsePipelineGraph(source.run.graph);
      if (!graph.ok) {
        throw new RerunPreconditionError(
          `Run ${sourceRunId} cannot be rerun: its stored graph is invalid: ${graph.problem}`,
        );
      }

      const unknownTypes = findUnknownNodeTypes(graph.value, deps.nodeTypes);
      if (unknownTypes.length > 0) {
        throw new RerunPreconditionError(
          `Run ${sourceRunId} cannot be rerun: ${describeUnknownNodeTypes(unknownTypes)}`,
        );
      }

      const runners = buildNodeRunnerRegistry(graph.value, deps.nodeTypes);
      const newRunId = await deps.rerunFromNode(sourceRunId, targetNodeId, runners);

      response.status(201).json(await loadCreatedRun(newRunId));
    },
  };
}
