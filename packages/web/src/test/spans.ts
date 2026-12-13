import type { SpanOutlineNode, TraceOutline } from "../api/types";

export const TRACE_ID = "0af7651916cd43dd8448eb211c80319c";
const BASE = Date.UTC(2026, 0, 1, 12, 0, 0);
export const at = (ms: number) => new Date(BASE + ms).toISOString();

let counter = 0;

/** A span outline with sensible defaults; ids are 16 hex characters. */
export function outlineSpan(
  overrides: Partial<SpanOutlineNode> & { name: string },
  children: SpanOutlineNode[] = [],
): SpanOutlineNode {
  counter += 1;
  const spanId = overrides.spanId ?? counter.toString(16).padStart(16, "0");
  const startTime = overrides.startTime ?? at(counter);
  const endTime = overrides.endTime ?? startTime;
  const span: SpanOutlineNode = {
    traceId: TRACE_ID,
    spanId,
    parentSpanId: null,
    kind: "function",
    status: "ok",
    sequence: counter,
    error: null,
    model: null,
    provider: null,
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    hasInput: true,
    hasOutput: true,
    payloadBytes: 100,
    durationMs: Date.parse(endTime) - Date.parse(startTime),
    ...overrides,
    startTime,
    endTime,
    children: children.map((child) => ({ ...child, parentSpanId: spanId })),
  };
  return span;
}

/**
 * The example agent's trace: weather-agent → llm, get_weather (fails),
 * get_weather (retried), llm. Same shape as examples/basic-agent.
 */
export function exampleOutline(): TraceOutline {
  const root = "a000000000000001";
  const spans = [
    outlineSpan(
      { spanId: root, name: "weather-agent", kind: "agent", startTime: at(0), endTime: at(7250), sequence: 1 },
      [
        outlineSpan({
          spanId: "a000000000000002",
          name: "openai.chat.completions.create",
          kind: "llm",
          startTime: at(10),
          endTime: at(1200),
          sequence: 2,
          model: "gpt-4o-mini",
          provider: "openai",
          inputTokens: 180,
          outputTokens: 20,
          costUsd: 0.000039,
        }),
        outlineSpan({
          spanId: "a000000000000003",
          name: "get_weather",
          kind: "tool",
          status: "error",
          startTime: at(1210),
          endTime: at(5230),
          sequence: 3,
          error: {
            type: "WeatherTimeoutError",
            message: "weather API timed out for Oslo",
            stack: "WeatherTimeoutError: weather API timed out for Oslo\n    at getWeather (agent.ts:40:13)",
          },
        }),
        outlineSpan({
          spanId: "a000000000000004",
          name: "get_weather",
          kind: "tool",
          startTime: at(5240),
          endTime: at(5300),
          sequence: 4,
        }),
        outlineSpan({
          spanId: "a000000000000005",
          name: "openai.chat.completions.create",
          kind: "llm",
          startTime: at(5310),
          endTime: at(7240),
          sequence: 5,
          model: "gpt-4o-mini",
          provider: "openai",
          inputTokens: 232,
          outputTokens: 18,
          costUsd: 0.000046,
        }),
      ],
    ),
  ];
  return {
    trace: {
      traceId: TRACE_ID,
      name: "weather-agent",
      rootSpanId: root,
      status: "ok",
      startTime: at(0),
      endTime: at(7250),
      durationMs: 7250,
      spanCount: 5,
      errorCount: 1,
      inputTokens: 412,
      outputTokens: 38,
      costUsd: 0.000085,
      updatedAt: at(7300),
      replayOf: null,
    },
    spans,
    orphans: [],
  };
}
