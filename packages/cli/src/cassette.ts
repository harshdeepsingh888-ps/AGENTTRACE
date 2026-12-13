/** The parts of a cassette (GET /v1/traces/:traceId/cassette) the CLI reads. */
export interface CassetteSpan {
  spanId: string;
  parentSpanId: string | null;
  name: string;
  kind: string;
  status: string;
  model?: string | null;
  usage?: { inputTokens?: number | null; outputTokens?: number | null; costUsd?: number | null };
}

export interface Cassette {
  format: "agenttrace.cassette";
  version: number;
  trace: {
    traceId: string;
    name: string | null;
    status: string | null;
    durationMs: number | null;
    spanCount: number;
  };
  spans: CassetteSpan[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The cassette, or a sentence saying what is wrong with it. */
export function readCassette(value: unknown): Cassette | string {
  if (!isObject(value) || value.format !== "agenttrace.cassette") {
    return 'not an AgentTrace cassette (its "format" is not "agenttrace.cassette")';
  }
  if (value.version !== 1) {
    return `cassette version ${JSON.stringify(value.version)} is not supported; this CLI reads version 1`;
  }
  if (!isObject(value.trace) || typeof value.trace.traceId !== "string") {
    return 'the cassette has no "trace" with a traceId';
  }
  if (!Array.isArray(value.spans)) {
    return 'the cassette has no "spans" list';
  }
  for (const [index, span] of value.spans.entries()) {
    if (!isObject(span) || typeof span.spanId !== "string" || typeof span.name !== "string" || typeof span.kind !== "string") {
      return `span ${index} has no spanId, name or kind`;
    }
  }
  return value as unknown as Cassette;
}

/** "Weather agent!" -> "weather-agent": a file name part. */
export function slug(text: string | null): string {
  const result = (text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return result === "" ? "trace" : result;
}

function tokens(span: CassetteSpan): string {
  const input = span.usage?.inputTokens;
  const output = span.usage?.outputTokens;
  if (typeof input !== "number" && typeof output !== "number") {
    return "";
  }
  return `  ${typeof input === "number" ? input : "?"} in / ${typeof output === "number" ? output : "?"} out tokens`;
}

/**
 * The cassette as a tree, one span a line: kind, name, status, tokens.
 * ASCII only, so it reads the same in every console.
 */
export function renderTree(cassette: Cassette): string[] {
  const { trace, spans } = cassette;
  const ids = new Set(spans.map((span) => span.spanId));
  const children = new Map<string | null, CassetteSpan[]>();
  for (const span of spans) {
    // A span whose parent is not in the cassette shows at the top.
    const parent = span.parentSpanId !== null && ids.has(span.parentSpanId) ? span.parentSpanId : null;
    children.set(parent, [...(children.get(parent) ?? []), span]);
  }

  const duration = trace.durationMs === null ? "" : `  ${trace.durationMs} ms`;
  const lines = [
    `Trace ${trace.traceId}  ${trace.name ?? "(no root)"}  ${trace.status ?? "?"}  ${trace.spanCount} span${trace.spanCount === 1 ? "" : "s"}${duration}`,
  ];
  const visit = (span: CassetteSpan, prefix: string, last: boolean): void => {
    const model = typeof span.model === "string" && span.model !== "" ? ` (${span.model})` : "";
    lines.push(`${prefix}${last ? "`- " : "|- "}${span.kind}  ${span.name}${model}  ${span.status}${tokens(span)}`);
    const kids = children.get(span.spanId) ?? [];
    kids.forEach((child, index) => visit(child, `${prefix}${last ? "   " : "|  "}`, index === kids.length - 1));
  };
  const roots = children.get(null) ?? [];
  roots.forEach((root, index) => visit(root, "", index === roots.length - 1));
  return lines;
}
