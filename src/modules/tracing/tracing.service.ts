import { pool } from "../../config/db";
import { createTracingRepository, type TracingRepository } from "./tracing.repo";
import type { IngestResult, IngestSpan, ProjectId } from "./types";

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
