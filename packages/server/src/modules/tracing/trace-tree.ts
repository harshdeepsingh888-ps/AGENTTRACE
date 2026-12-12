import type { SpanId, SpanNode, StoredSpan } from "./types";

export interface SpanTree {
  /** Spans without a parent, each with its subtree. */
  roots: SpanNode[];
  /** Spans whose parent is not in the trace (yet), each with its subtree. */
  orphans: SpanNode[];
}

/**
 * startTime, then sequence (spans without one last), then spanId: a total
 * order, so the tree is deterministic. Sequence alone would not do: it is
 * per client, and spans from a client that sends none still need an order.
 * Matches GET_SPANS_SQL in tracing.repo.ts.
 */
export function compareSpans(a: StoredSpan, b: StoredSpan): number {
  // Both are normalized UTC ISO strings, so text order is time order.
  if (a.startTime !== b.startTime) {
    return a.startTime < b.startTime ? -1 : 1;
  }
  if (a.sequence !== b.sequence) {
    if (a.sequence === null) {
      return 1;
    }
    if (b.sequence === null) {
      return -1;
    }
    return a.sequence - b.sequence;
  }
  return a.spanId < b.spanId ? -1 : a.spanId > b.spanId ? 1 : 0;
}

function toNode(span: StoredSpan): SpanNode {
  return {
    ...span,
    durationMs: Date.parse(span.endTime) - Date.parse(span.startTime),
    children: [],
  };
}

/**
 * Builds the span tree of one trace. Linking is O(n) through a map from
 * span id to node (after one sort, so every list comes out in order).
 *
 * Every span appears exactly once. A span whose parent has not arrived is
 * reported under `orphans` with its subtree, never dropped: spans of a
 * trace arrive in any order and across batches. Parent links that form a
 * cycle (possible only with a misbehaving client) are cut at the cycle's
 * earliest span, which is then reported as an orphan, so the result is
 * always a finite tree that serializes to JSON.
 */
export function buildSpanTree(spans: readonly StoredSpan[]): SpanTree {
  const nodes = [...spans].sort(compareSpans).map(toNode);
  const nodeById = new Map<SpanId, SpanNode>(nodes.map((node) => [node.spanId, node]));
  const childrenById = new Map<SpanId, SpanNode[]>();

  const roots: SpanNode[] = [];
  const orphanCandidates: SpanNode[] = [];

  for (const node of nodes) {
    if (node.parentSpanId === null) {
      roots.push(node);
    } else if (!nodeById.has(node.parentSpanId)) {
      orphanCandidates.push(node);
    } else {
      const siblings = childrenById.get(node.parentSpanId);
      if (siblings === undefined) {
        childrenById.set(node.parentSpanId, [node]);
      } else {
        siblings.push(node);
      }
    }
  }

  // Attach children by walking down from each top-level node, so a span
  // reachable only through a cycle is never attached.
  const attached = new Set<SpanId>();
  function attachSubtree(top: SpanNode): void {
    attached.add(top.spanId);
    const pending = [top];
    for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
      for (const child of childrenById.get(node.spanId) ?? []) {
        if (!attached.has(child.spanId)) {
          attached.add(child.spanId);
          node.children.push(child);
          pending.push(child);
        }
      }
    }
  }

  roots.forEach(attachSubtree);
  orphanCandidates.forEach(attachSubtree);

  // Whatever is left is on a parent cycle or below one: following parent
  // links from it never reaches a root or an orphan. Find the cycle, cut
  // it at its earliest span, and report that span as an orphan; attaching
  // its subtree also attaches everything hanging below the cycle, so each
  // span is walked a bounded number of times.
  const orphans = [...orphanCandidates];
  const parentOf = (node: SpanNode): SpanNode => {
    const parent = node.parentSpanId === null ? undefined : nodeById.get(node.parentSpanId);
    if (parent === undefined) {
      throw new Error(`Span ${node.spanId} was expected to have a parent in the trace`);
    }
    return parent;
  };

  for (const node of nodes) {
    if (attached.has(node.spanId)) {
      continue;
    }

    const seen = new Set<SpanId>();
    let onCycle = node;
    while (!seen.has(onCycle.spanId)) {
      seen.add(onCycle.spanId);
      onCycle = parentOf(onCycle);
    }

    let cut = onCycle;
    for (let member = parentOf(onCycle); member !== onCycle; member = parentOf(member)) {
      if (compareSpans(member, cut) < 0) {
        cut = member;
      }
    }

    attachSubtree(cut);
    orphans.push(cut);
  }
  orphans.sort(compareSpans);

  return { roots, orphans };
}
