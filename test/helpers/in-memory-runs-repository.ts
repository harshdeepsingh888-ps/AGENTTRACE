import { randomUUID } from "node:crypto";

import type { PipelineGraph } from "../../src/modules/graph/types";
import type { RunsRepository } from "../../src/modules/runs/runs.repo";
import type {
  PersistedNodeResult,
  PersistedRun,
  RunId,
  RunStatus,
} from "../../src/modules/runs/types";

/**
 * A RunsRepository kept in memory, for running the real runs service in
 * tests without PostgreSQL. Ids are real UUIDs, because the HTTP layer
 * rejects anything else, and createdAt comes from a fake clock that
 * advances on every write, so "newest first" ordering is deterministic.
 */
export interface InMemoryRunsRepository extends RunsRepository {
  /** How many times createRun has been called, including by seedRun. */
  createRunCalls(): number;
  /**
   * Stores a run directly, bypassing the service: for states the API
   * cannot produce on demand, such as a run still "running" or a graph
   * written before node types existed (hence `graph: unknown`).
   */
  seedRun(run: { status: RunStatus; graph: unknown }): Promise<RunId>;
}

// Simulates the JSONB boundary: values come back as fresh JSON copies, so
// a test can never observe an object the service still holds.
function roundTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function createInMemoryRunsRepository(): InMemoryRunsRepository {
  const runs = new Map<RunId, PersistedRun>();
  const nodeResultsByRun = new Map<RunId, PersistedNodeResult[]>();
  let clockMs = Date.parse("2026-01-01T00:00:00.000Z");
  let createRunCalls = 0;

  function now(): string {
    clockMs += 1000;
    return new Date(clockMs).toISOString();
  }

  function requireRun(runId: RunId): PersistedRun {
    const run = runs.get(runId);
    if (run === undefined) {
      throw new Error(`run not found: ${runId}`);
    }
    return run;
  }

  const repository: InMemoryRunsRepository = {
    async createRun(graph) {
      createRunCalls += 1;
      const id = randomUUID();
      runs.set(id, {
        id,
        status: "pending",
        graph: roundTrip(graph),
        createdAt: now(),
        startedAt: null,
        completedAt: null,
      });
      nodeResultsByRun.set(id, []);
      return id;
    },

    async markRunRunning(runId) {
      const run = requireRun(runId);
      run.status = "running";
      run.startedAt = now();
    },

    async insertNodeResult(runId, result) {
      requireRun(runId);
      nodeResultsByRun.get(runId)?.push({
        id: randomUUID(),
        runId,
        nodeId: result.nodeId,
        status: result.status,
        input: roundTrip(result.input),
        output: result.status === "success" ? roundTrip(result.output) : null,
        error: result.status === "failed" ? roundTrip(result.error) : null,
        startedAt: result.startedAt,
        completedAt: result.completedAt,
        durationMs: result.durationMs,
        createdAt: now(),
      });
    },

    async finalizeRun(runId, status) {
      const run = requireRun(runId);
      run.status = status;
      run.completedAt = now();
    },

    async getRunById(runId) {
      const run = runs.get(runId);
      if (run === undefined) {
        return null;
      }
      return roundTrip({ run, nodeResults: nodeResultsByRun.get(runId) ?? [] });
    },

    async listRuns(limit) {
      const newestFirst = [...runs.values()].sort(
        (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
      );
      return roundTrip(newestFirst.slice(0, limit));
    },

    createRunCalls() {
      return createRunCalls;
    },

    async seedRun({ status, graph }) {
      // Deliberately unchecked: this models whatever a JSONB column holds.
      const runId = await repository.createRun(graph as PipelineGraph);
      requireRun(runId).status = status;
      return runId;
    },
  };

  return repository;
}
