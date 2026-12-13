import type { Cassette, CassetteSpan } from "./replay/types";
import type { ExportedSpan, JsonValue } from "./types";

/** The cassette format and version, as GET /v1/traces/:traceId/cassette writes them. */
const CASSETTE_FORMAT = "agenttrace.cassette";
const CASSETTE_VERSION = 1;

/**
 * Collects one trace for at.record: the first new trace started inside
 * the recorded function. Counts its open spans, so at.record can wait
 * until every one has ended.
 */
export class TraceRecorder {
  traceId: string | undefined;
  private readonly spans: ExportedSpan[] = [];
  private open = 0;
  private waiting: Array<() => void> = [];

  /** Claims the trace that starts now; false once one is claimed. */
  claim(traceId: string): boolean {
    if (this.traceId !== undefined) {
      return false;
    }
    this.traceId = traceId;
    return true;
  }

  started(): void {
    this.open += 1;
  }

  /** A span of the trace ended; `span` is undefined when it could not be read. */
  ended(span: ExportedSpan | undefined): void {
    if (span !== undefined) {
      this.spans.push(span);
    }
    this.open = Math.max(0, this.open - 1);
    if (this.open === 0) {
      const waiting = this.waiting;
      this.waiting = [];
      for (const resolve of waiting) {
        resolve();
      }
    }
  }

  /** Resolves once every span started so far has ended. */
  idle(): Promise<void> {
    return this.open === 0 ? Promise.resolve() : new Promise((resolve) => this.waiting.push(resolve));
  }

  cassette(exportedAt: Date): Cassette | undefined {
    return this.traceId === undefined ? undefined : cassetteFromSpans(this.traceId, this.spans, exportedAt);
  }
}

function byStart(a: ExportedSpan, b: ExportedSpan): number {
  return (
    Date.parse(a.startTime) - Date.parse(b.startTime) ||
    a.sequence - b.sequence ||
    (a.spanId < b.spanId ? -1 : a.spanId > b.spanId ? 1 : 0)
  );
}

/** Through JSON, as storage returns it: undefined members dropped, -0 as 0. */
function stored<T extends JsonValue>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function toCassetteSpan(span: ExportedSpan): CassetteSpan {
  const result: CassetteSpan = {
    spanId: span.spanId,
    parentSpanId: span.parentSpanId ?? null,
    name: span.name,
    kind: span.kind,
    sequence: span.sequence,
    startTime: new Date(span.startTime).toISOString(),
    endTime: new Date(span.endTime).toISOString(),
    status: span.status,
    attributes: span.attributes === undefined ? {} : stored(span.attributes),
    model: span.model ?? null,
    provider: span.provider ?? null,
    usage: {
      inputTokens: span.inputTokens ?? null,
      outputTokens: span.outputTokens ?? null,
      costUsd: span.costUsd ?? null,
    },
  };
  // Absent means not recorded; a recorded null stays null.
  if (span.input !== undefined) {
    result.input = stored(span.input);
  }
  if (span.output !== undefined) {
    result.output = stored(span.output);
  }
  if (span.error !== undefined) {
    result.error = stored(span.error);
  }
  return result;
}

/**
 * The cassette the server's GET /v1/traces/:traceId/cassette returns for
 * these spans of one trace, built by the same rules:
 *
 * - the root is the first span without a parent, by start time, sequence
 *   and span id; the trace has its name and status;
 * - the trace starts at its first span's start and ends at its last end;
 * - spans in sequence order (then span id).
 */
export function cassetteFromSpans(traceId: string, spans: readonly ExportedSpan[], exportedAt: Date): Cassette {
  const own = spans.filter((span) => span.traceId === traceId);
  const root = own.filter((span) => span.parentSpanId === undefined).sort(byStart)[0];
  const startedAt = Math.min(...own.map((span) => Date.parse(span.startTime)));
  const endedAt = Math.max(...own.map((span) => Date.parse(span.endTime)));
  return {
    format: CASSETTE_FORMAT,
    version: CASSETTE_VERSION,
    exportedAt: exportedAt.toISOString(),
    trace: {
      traceId,
      name: root?.name ?? "",
      status: root?.status ?? (own.some((span) => span.status === "error") ? "error" : "ok"),
      startedAt: new Date(startedAt).toISOString(),
      endedAt: new Date(endedAt).toISOString(),
      durationMs: endedAt - startedAt,
      spanCount: own.length,
    },
    spans: [...own]
      .sort((a, b) => a.sequence - b.sequence || (a.spanId < b.spanId ? -1 : a.spanId > b.spanId ? 1 : 0))
      .map(toCassetteSpan),
  };
}
