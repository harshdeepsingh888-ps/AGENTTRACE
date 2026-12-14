import { createHash } from "node:crypto";

import { compareSpans } from "../../src/modules/tracing/trace-tree";
import { mostCommonCostNote, type TracingRepository } from "../../src/modules/tracing/tracing.repo";
import type {
  DiffSource,
  DiffSpan,
  IngestSpan,
  ProjectId,
  SpanOutline,
  StoredSpan,
  TraceFilter,
  TraceId,
  TraceSummary,
} from "../../src/modules/tracing/types";
import type { JsonValue } from "../../src/shared/json";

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

/** A string attribute that matches `pattern`, else null: what the SQL upsert keeps. */
function idAttribute(span: IngestSpan | undefined, key: string, pattern: RegExp): string | null {
  const value = span?.attributes[key];
  return typeof value === "string" && pattern.test(value) ? value : null;
}

/** A call that was made: no replay mode, or "live", as the SQL reads it. */
function liveCall(span: IngestSpan): boolean {
  return !Object.hasOwn(span.attributes, "agenttrace.replay.mode") || span.attributes["agenttrace.replay.mode"] === "live";
}

/** The LLM span counts the SQL works out when it reads a trace. */
function llmCounts(spans: IngestSpan[]): Pick<TraceSummary, "llmSpanCount" | "unpricedLlmSpanCount" | "unpricedCostNote"> {
  const llm = spans.filter((span) => span.kind === "llm");
  const unpriced = llm.filter(
    (span) => span.costUsd === null && (span.inputTokens !== null || span.outputTokens !== null) && liveCall(span),
  );
  const notes: Record<string, number> = {};
  for (const span of llm) {
    if (span.costNote !== null) {
      notes[span.costNote] = (notes[span.costNote] ?? 0) + 1;
    }
  }
  return {
    llmSpanCount: llm.length,
    unpricedLlmSpanCount: unpriced.length,
    unpricedCostNote: mostCommonCostNote(notes),
  };
}

function summarize(traceId: TraceId, spans: IngestSpan[]): TraceSummary {
  const root = spans.filter((span) => span.parentSpanId === null).sort(compareSpans)[0];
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
    costSource: spans.some((span) => span.costSource === "estimated")
      ? "estimated"
      : spans.some((span) => span.costUsd !== null)
        ? "reported"
        : null,
    ...llmCounts(spans),
    updatedAt: UPDATED_AT,
    replayOf: replayOfRoot(root),
  };
}

function replayOfRoot(root: IngestSpan | undefined): TraceSummary["replayOf"] {
  const traceId = idAttribute(root, "agenttrace.replay.source_trace_id", /^[0-9a-f]{32}$/);
  const spanId = idAttribute(root, "agenttrace.replay.from_span_id", /^[0-9a-f]{16}$/);
  return traceId !== null && spanId !== null ? { traceId, spanId } : null;
}

/** JSON with sorted keys, like JSONB's text: equal values, equal text. */
function canonical(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key] as JsonValue)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function md5(value: JsonValue | undefined): string | null {
  return value === undefined ? null : createHash("md5").update(canonical(value), "utf8").digest("hex");
}

function stringAttribute(span: IngestSpan, key: string): string | null {
  const value = span.attributes[key];
  return typeof value === "string" ? value : null;
}

function toDiffSpan(span: IngestSpan): DiffSpan {
  return {
    spanId: span.spanId,
    parentSpanId: span.parentSpanId,
    name: span.name,
    kind: span.kind,
    status: span.status,
    startTime: span.startTime,
    endTime: span.endTime,
    durationMs: Date.parse(span.endTime) - Date.parse(span.startTime),
    sequence: span.sequence,
    errorType: span.error?.type ?? null,
    errorMessage: span.error?.message ?? null,
    model: span.model,
    provider: span.provider,
    inputTokens: span.inputTokens,
    outputTokens: span.outputTokens,
    costUsd: span.costUsd,
    costSource: span.costSource,
    inputHash: md5(span.input),
    outputHash: md5(span.output),
    replaySourceSpanId: stringAttribute(span, "agenttrace.replay.source_span_id"),
    replayMode: stringAttribute(span, "agenttrace.replay.mode"),
  };
}

function matchesFilter(trace: TraceSummary, filter: TraceFilter): boolean {
  if (filter.status !== null && trace.status !== filter.status) {
    return false;
  }
  const replayOf = filter.replayOf ?? null;
  if (replayOf !== null && trace.replayOf?.traceId !== replayOf) {
    return false;
  }
  if (filter.nameContains !== null) {
    // Like ILIKE '%text%' with the wildcards escaped: a literal substring.
    return (
      trace.name !== null && trace.name.toLowerCase().includes(filter.nameContains.toLowerCase())
    );
  }
  return true;
}

/** Bytes of a value as JSON text, the way payloadBytes counts. */
function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function toOutline(span: IngestSpan): SpanOutline {
  const { input, output, attributes, ...rest } = structuredClone(span);
  const hasInput = Object.prototype.hasOwnProperty.call(span, "input");
  const hasOutput = Object.prototype.hasOwnProperty.call(span, "output");
  return {
    ...rest,
    hasInput,
    hasOutput,
    payloadBytes:
      (hasInput ? jsonBytes(input) : 0) + (hasOutput ? jsonBytes(output) : 0) + jsonBytes(attributes),
    replayMode: textAttribute(span, "agenttrace.replay.mode"),
  };
}

/** An attribute as the outline sends it: a string as is, any other value as its JSON text ("null" too), null without one. */
function textAttribute(span: IngestSpan, key: string): string | null {
  const value = span.attributes[key];
  return value === undefined ? null : typeof value === "string" ? value : JSON.stringify(value);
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

    async listTraces(projectId, { limit, after, filter }) {
      return [...spansByTrace(projectId)]
        .map(([traceId, spans]) => summarize(traceId, spans))
        .sort(newestFirst)
        .filter(
          (trace) =>
            after === null ||
            trace.startTime < after.startTime ||
            (trace.startTime === after.startTime && trace.traceId < after.traceId),
        )
        .filter((trace) => matchesFilter(trace, filter))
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

    async getTraceOutline(projectId, traceId) {
      const spans = spansByTrace(projectId).get(traceId);
      if (spans === undefined) {
        return null;
      }

      return { trace: summarize(traceId, spans), spans: spans.map(toOutline) };
    },

    async getSpan(projectId, traceId, spanId) {
      const span = spansByProject.get(projectId)?.get(`${traceId}/${spanId}`);
      return span === undefined ? null : structuredClone(span);
    },

    async getDiffSources(projectId, baseTraceId, headTraceId) {
      const traces = spansByTrace(projectId);
      const read = (traceId: TraceId): DiffSource | null => {
        const spans = traces.get(traceId);
        return spans === undefined
          ? null
          : { trace: summarize(traceId, spans), spans: [...spans].sort(compareSpans).map(toDiffSpan) };
      };
      const base = read(baseTraceId);
      return { base, head: base === null ? null : read(headTraceId) };
    },
  };
}
