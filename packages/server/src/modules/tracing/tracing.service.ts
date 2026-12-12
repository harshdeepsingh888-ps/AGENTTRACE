import { pool } from "../../config/db";
import { encodeCursor } from "./cursor";
import { buildSpanTree } from "./trace-tree";
import { createTracingRepository, type TracingRepository } from "./tracing.repo";
import type {
  IngestResult,
  IngestSpan,
  ProjectId,
  TraceCursor,
  TraceDetail,
  TraceId,
  TracePage,
} from "./types";

export interface TracingServiceDeps {
  repository: TracingRepository;
}

const defaultDeps: TracingServiceDeps = {
  repository: createTracingRepository(pool),
};

/**
 * Stores a validated batch for `projectId`. Idempotent: spans already
 * stored are counted as duplicates and left unchanged, so SDK retries are
 * safe.
 */
export async function ingestSpans(
  projectId: ProjectId,
  spans: readonly IngestSpan[],
  deps: TracingServiceDeps = defaultDeps,
): Promise<IngestResult> {
  return deps.repository.ingestSpans(projectId, spans);
}

/**
 * One page of `projectId`'s traces, newest first. Fetches one row more
 * than asked for: whether it exists decides if there is a next page, with
 * no COUNT query and no empty last page.
 */
export async function listTraces(
  projectId: ProjectId,
  limit: number,
  after: TraceCursor | null,
  deps: TracingServiceDeps = defaultDeps,
): Promise<TracePage> {
  const rows = await deps.repository.listTraces(projectId, { limit: limit + 1, after });
  const traces = rows.slice(0, limit);
  const last = traces[traces.length - 1];

  return {
    traces,
    nextCursor:
      rows.length > limit && last !== undefined
        ? encodeCursor({ startTime: last.startTime, traceId: last.traceId })
        : null,
  };
}

/** A trace with its span tree, or null if `projectId` has no such trace. */
export async function getTraceDetail(
  projectId: ProjectId,
  traceId: TraceId,
  deps: TracingServiceDeps = defaultDeps,
): Promise<TraceDetail | null> {
  const stored = await deps.repository.getTrace(projectId, traceId);
  if (stored === null) {
    return null;
  }

  const { roots, orphans } = buildSpanTree(stored.spans);
  return { trace: stored.trace, spans: roots, orphans };
}
