import type { Cassette, CassetteSpan } from "../../src/replay/types";
import type { ExportedSpan, JsonValue } from "../../src/types";

/**
 * The cassette the server would build from these spans: the spans of the
 * trace of `traceId` (default: the first span's), through a JSON round
 * trip like storage, in sequence order.
 */
export function toCassette(spans: readonly ExportedSpan[], traceId?: string): Cassette {
  const wanted = traceId ?? spans[0]?.traceId;
  const own = spans.filter((span) => span.traceId === wanted);
  const root = own.find((span) => span.parentSpanId === undefined);
  if (wanted === undefined || root === undefined) {
    throw new Error("toCassette: no root span");
  }
  const roundTrip = (value: JsonValue): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;
  const cassetteSpans: CassetteSpan[] = own
    .map((span) => {
      const out: CassetteSpan = {
        spanId: span.spanId,
        parentSpanId: span.parentSpanId ?? null,
        name: span.name,
        kind: span.kind,
        sequence: span.sequence,
        startTime: span.startTime,
        endTime: span.endTime,
        status: span.status,
        attributes: span.attributes === undefined ? {} : (roundTrip(span.attributes) as CassetteSpan["attributes"]),
        model: span.model ?? null,
        provider: span.provider ?? null,
        usage: {
          inputTokens: span.inputTokens ?? null,
          outputTokens: span.outputTokens ?? null,
          costUsd: span.costUsd ?? null,
        },
      };
      if (span.input !== undefined) {
        out.input = roundTrip(span.input);
      }
      if (span.output !== undefined) {
        out.output = roundTrip(span.output);
      }
      if (span.error !== undefined) {
        out.error = { ...span.error };
      }
      return out;
    })
    .sort((a, b) => a.sequence - b.sequence);
  return {
    format: "agenttrace.cassette",
    version: 1,
    exportedAt: "2026-01-01T00:00:00.000Z",
    trace: {
      traceId: wanted,
      name: root.name,
      status: root.status,
      startedAt: root.startTime,
      endedAt: root.endTime,
      durationMs: 0,
      spanCount: cassetteSpans.length,
    },
    spans: cassetteSpans,
  };
}
