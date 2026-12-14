import type { SpanOutlineNode } from "../api/types";

/**
 * What at.replay would do from a span, as far as the outline tells: the
 * SDK's rules, with every span's replay option at its default.
 *
 * - The replay goes live at the chosen span P. P and its ancestors run.
 * - Spans that started before P (a lower sequence) of kind llm, tool or
 *   retrieval are served from the recording; what ran inside a served span
 *   does not run at all, so its subtree counts as served too.
 * - Everything else runs live.
 *
 * The SDK replays the tree under the trace's first root, so a span outside
 * it (an orphan, or under a second root) cannot be replayed from, and nor
 * can a span with no sequence: it was recorded by an SDK from before
 * replay, or sent by another client, and its place in the run is unknown.
 */

export const SERVED_KINDS: ReadonlySet<string> = new Set(["llm", "tool", "retrieval"]);

export type ReplayPlan =
  | {
      available: true;
      /** Served spans with no served ancestor: the calls a replay does not make. */
      steps: number;
      /** Recorded usage of the served spans and everything under them. */
      inputTokens: number;
      outputTokens: number;
      /**
       * Their recorded cost; null unless every one of them recorded a cost
       * (a tool or an unpriced model records none), so a partial sum is
       * never shown as the total.
       */
      costUsd: number | null;
      /** Some of that cost is the server's estimate, not a reported one. */
      costEstimated: boolean;
    }
  | { available: false; reason: string };

export function replayPlan(
  roots: readonly SpanOutlineNode[],
  spanId: string,
): ReplayPlan {
  const root = roots[0];
  if (root === undefined) {
    return { available: false, reason: "This trace has no root span to replay." };
  }
  const path = pathTo(root, spanId);
  if (path === null) {
    return {
      available: false,
      reason:
        "This span is not under the trace's first root span, so a replay of the trace never reaches it.",
    };
  }
  const point = path[path.length - 1] as SpanOutlineNode;
  if (point.sequence === null) {
    return {
      available: false,
      reason:
        "This span has no sequence number, so its place in the run is unknown. Spans recorded by an " +
        "AgentTrace SDK with replay support have one.",
    };
  }

  const ancestors = new Set(path.slice(0, -1));
  const plan = {
    available: true as const,
    steps: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0 as number | null,
    costEstimated: false,
  };
  const stack: SpanOutlineNode[] = [root];
  while (stack.length > 0) {
    const span = stack.pop() as SpanOutlineNode;
    const served =
      span !== point &&
      !ancestors.has(span) &&
      span.sequence !== null &&
      span.sequence < point.sequence &&
      SERVED_KINDS.has(span.kind);
    if (served) {
      plan.steps += 1;
      addUsage(plan, span);
      continue;
    }
    stack.push(...span.children);
  }
  plan.costUsd = plan.costUsd === null ? null : Math.round(plan.costUsd * 1e8) / 1e8;
  return plan;
}

/** The spans from `root` down to the span with `spanId`, or null if it is not under `root`. */
function pathTo(root: SpanOutlineNode, spanId: string): SpanOutlineNode[] | null {
  const stack: Array<{ span: SpanOutlineNode; path: SpanOutlineNode[] }> = [{ span: root, path: [root] }];
  while (stack.length > 0) {
    const { span, path } = stack.pop() as { span: SpanOutlineNode; path: SpanOutlineNode[] };
    if (span.spanId === spanId) {
      return path;
    }
    for (const child of span.children) {
      stack.push({ span: child, path: [...path, child] });
    }
  }
  return null;
}

function addUsage(
  plan: { inputTokens: number; outputTokens: number; costUsd: number | null; costEstimated: boolean },
  top: SpanOutlineNode,
): void {
  const stack = [top];
  while (stack.length > 0) {
    const span = stack.pop() as SpanOutlineNode;
    plan.inputTokens += span.inputTokens ?? 0;
    plan.outputTokens += span.outputTokens ?? 0;
    // One span without a cost makes the total unknown.
    plan.costUsd = plan.costUsd === null || span.costUsd === null ? null : plan.costUsd + span.costUsd;
    plan.costEstimated ||= span.costSource === "estimated";
    stack.push(...span.children);
  }
}

/**
 * The code to paste into the user's program, ids filled in. One option
 * per line, so the dialog shows every line whole, with no scrolling.
 */
export function replaySnippet(sourceTraceId: string, fromSpanId: string): string {
  return [
    "const result = await at.replay(",
    "  {",
    `    sourceTraceId: ${JSON.stringify(sourceTraceId)},`,
    `    fromSpanId: ${JSON.stringify(fromSpanId)},`,
    "  },",
    "  () => /* call your agent's entry point */,",
    ");",
    "console.log(result.traceId, result.divergences);",
  ].join("\n");
}
