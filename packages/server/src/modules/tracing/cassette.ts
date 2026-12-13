import { ConflictError } from "../../shared/errors";
import type { StoredTrace } from "./tracing.repo";
import type { Cassette, CassetteSpan, StoredSpan } from "./types";

export const CASSETTE_FORMAT = "agenttrace.cassette";
export const CASSETTE_VERSION = 1;
/** Unnumbered spans listed in a not_replayable error, at most. */
export const MAX_LISTED_UNSEQUENCED_SPANS = 20;

function toCassetteSpan(span: StoredSpan & { sequence: number }): CassetteSpan {
  const result: CassetteSpan = {
    spanId: span.spanId,
    parentSpanId: span.parentSpanId,
    name: span.name,
    kind: span.kind,
    sequence: span.sequence,
    startTime: span.startTime,
    endTime: span.endTime,
    status: span.status,
    attributes: span.attributes,
    model: span.model,
    provider: span.provider,
    usage: { inputTokens: span.inputTokens, outputTokens: span.outputTokens, costUsd: span.costUsd },
  };
  // Absent means not recorded; a recorded null stays null.
  if (Object.prototype.hasOwnProperty.call(span, "input")) {
    result.input = span.input;
  }
  if (Object.prototype.hasOwnProperty.call(span, "output")) {
    result.output = span.output;
  }
  if (span.error !== null) {
    result.error = span.error;
  }
  return result;
}

function hasSequence(span: StoredSpan): span is StoredSpan & { sequence: number } {
  return span.sequence !== null;
}

/**
 * A stored trace as a cassette, or a ConflictError when it cannot be
 * replayed yet or at all:
 *
 * - trace_incomplete: the root span has not arrived, so there is nothing to
 *   start a replay from. It may still come; asking again later can work.
 * - not_replayable: some span has no sequence (a client other than the
 *   SDK, or spans stored before sequences existed). Replay matches calls to
 *   recorded spans in the order they started, which only the sequence
 *   gives reliably. Up to MAX_LISTED_UNSEQUENCED_SPANS ids are listed.
 */
export function buildCassette({ trace, spans }: StoredTrace, exportedAt: Date): Cassette {
  if (trace.rootSpanId === null || trace.name === null) {
    throw new ConflictError(
      "trace_incomplete",
      `Trace ${trace.traceId} has no root span yet, so it cannot be replayed. Try again once it arrives.`,
    );
  }

  const unsequenced = spans.filter((span) => span.sequence === null);
  if (unsequenced.length > 0) {
    throw new ConflictError(
      "not_replayable",
      `Trace ${trace.traceId} cannot be replayed: ${unsequenced.length} of its spans have no sequence ` +
        "(sent by a client other than the AgentTrace SDK, or before it numbered spans).",
      unsequenced.slice(0, MAX_LISTED_UNSEQUENCED_SPANS).map((span) => ({ spanId: span.spanId })),
    );
  }

  const ordered = spans
    .filter(hasSequence)
    .sort((a, b) => a.sequence - b.sequence || (a.spanId < b.spanId ? -1 : a.spanId > b.spanId ? 1 : 0));

  return {
    format: CASSETTE_FORMAT,
    version: CASSETTE_VERSION,
    exportedAt: exportedAt.toISOString(),
    trace: {
      traceId: trace.traceId,
      name: trace.name,
      status: trace.status,
      startedAt: trace.startTime,
      endedAt: trace.endTime,
      durationMs: trace.durationMs,
      spanCount: trace.spanCount,
    },
    spans: ordered.map(toCassetteSpan),
  };
}
