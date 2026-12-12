import type { TracingRepository } from "../../src/modules/tracing/tracing.repo";
import type {
  IngestSpan,
  ProjectId,
  StoredSpan,
  TraceId,
  TraceSummary,
} from "../../src/modules/tracing/types";

/**
 * A TracingRepository over plain maps, for HTTP tests that need no
 * database. It follows the SQL implementation's rules: idempotent per
 * (project, trace, span) keeping the first-written copy, summaries
 * computed from all of a trace's spans, newest-first keyset order, and
 * every read scoped to one project.
 */
export interface InMemoryTracingRepository extends TracingRepository {
  /** Stored spans per project, keyed by `traceId/spanId`. */
  readonly spansByProject: Map<ProjectId, Map<string, IngestSpan>>;
  /** Every ingest call, in order. */
  readonly ingestCalls: Array<{ projectId: ProjectId; spans: readonly IngestSpan[] }>;
}

const UPDATED_AT = "2026-06-01T00:00:00.000Z";

function sumOrNull(values: Array<number | null>): number | null {
  const recorded = values.filter((value): value is number => value !== null);
  return recorded.length === 0 ? null : recorded.reduce((sum, value) => sum + value, 0);
}

function byStartThenSpanId(a: IngestSpan, b: IngestSpan): number {
  return a.startTime === b.startTime
    ? a.spanId.localeCompare(b.spanId)
    : a.startTime.localeCompare(b.startTime);
}

function summarize(traceId: TraceId, spans: IngestSpan[]): TraceSummary {
  const root = spans.filter((span) => span.parentSpanId === null).sort(byStartThenSpanId)[0];
  const startTime = spans.map((span) => span.startTime).sort()[0] ?? "";
  const endTime = spans.map((span) => span.endTime).sort().reverse()[0] ?? "";
  const errorCount = spans.filter((span) => span.status === "error").length;

  return {
    traceId,
    name: root?.name ?? null,
    rootSpanId: root?.spanId ?? null,
    status: root?.status ?? (errorCount > 0 ? "error" : "ok"),
    startTime,
    endTime,
    durationMs: Date.parse(endTime) - Date.parse(startTime),
    spanCount: spans.length,
    errorCount,
    inputTokens: sumOrNull(spans.map((span) => span.inputTokens)),
    outputTokens: sumOrNull(spans.map((span) => span.outputTokens)),
    costUsd: sumOrNull(spans.map((span) => span.costUsd)),
    updatedAt: UPDATED_AT,
  };
}

/** Newest first: startTime DESC, then traceId DESC. */
function newestFirst(a: TraceSummary, b: TraceSummary): number {
  return a.startTime === b.startTime
    ? b.traceId.localeCompare(a.traceId)
    : b.startTime.localeCompare(a.startTime);
}

export function createInMemoryTracingRepository(): InMemoryTracingRepository {
  const spansByProject = new Map<ProjectId, Map<string, IngestSpan>>();
  const ingestCalls: Array<{ projectId: ProjectId; spans: readonly IngestSpan[] }> = [];

  function spansByTrace(projectId: ProjectId): Map<TraceId, IngestSpan[]> {
    const grouped = new Map<TraceId, IngestSpan[]>();
    for (const span of spansByProject.get(projectId)?.values() ?? []) {
      const spans = grouped.get(span.traceId) ?? [];
      spans.push(span);
      grouped.set(span.traceId, spans);
    }
    return grouped;
  }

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

    async listTraces(projectId, { limit, after }) {
      return [...spansByTrace(projectId)]
        .map(([traceId, spans]) => summarize(traceId, spans))
        .sort(newestFirst)
        .filter(
          (trace) =>
            after === null ||
            trace.startTime < after.startTime ||
            (trace.startTime === after.startTime && trace.traceId < after.traceId),
        )
        .slice(0, limit);
    },

    async getTrace(projectId, traceId) {
      const spans = spansByTrace(projectId).get(traceId);
      if (spans === undefined) {
        return null;
      }

      return {
        trace: summarize(traceId, spans),
        spans: spans.map((span): StoredSpan => structuredClone(span)),
      };
    },
  };
}
