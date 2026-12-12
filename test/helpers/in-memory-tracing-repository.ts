import type { TracingRepository } from "../../src/modules/tracing/tracing.repo";
import type { IngestSpan, ProjectId } from "../../src/modules/tracing/types";

/**
 * A TracingRepository over plain maps, for HTTP tests that need no
 * database. Like the real one, it is idempotent per (project, trace, span)
 * and keeps the first-written copy of a span.
 */
export interface InMemoryTracingRepository extends TracingRepository {
  /** Stored spans per project, keyed by `traceId/spanId`. */
  readonly spansByProject: Map<ProjectId, Map<string, IngestSpan>>;
  /** Every ingest call, in order. */
  readonly ingestCalls: Array<{ projectId: ProjectId; spans: readonly IngestSpan[] }>;
}

export function createInMemoryTracingRepository(): InMemoryTracingRepository {
  const spansByProject = new Map<ProjectId, Map<string, IngestSpan>>();
  const ingestCalls: Array<{ projectId: ProjectId; spans: readonly IngestSpan[] }> = [];

  return {
    spansByProject,
    ingestCalls,

    async ingestSpans(projectId, spans) {
      ingestCalls.push({ projectId, spans });

      let stored = spansByProject.get(projectId);
      if (stored === undefined) {
        stored = new Map();
        spansByProject.set(projectId, stored);
      }

      let accepted = 0;
      for (const span of spans) {
        const key = `${span.traceId}/${span.spanId}`;
        if (!stored.has(key)) {
          stored.set(key, structuredClone(span));
          accepted += 1;
        }
      }

      return { accepted, duplicates: spans.length - accepted };
    },
  };
}
