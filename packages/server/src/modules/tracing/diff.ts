import { compareSpans } from "./trace-tree";
import type {
  CostSource,
  DiffChange,
  DiffNumbers,
  DiffRelation,
  DiffRow,
  DiffSource,
  DiffSpan,
  DiffState,
  DiffSummary,
  SpanBrief,
  TraceDiff,
} from "./types";

/**
 * Compares two traces span by span: GET /v1/diff.
 *
 * Alignment: when head is a replay of base (its replayOf names base), each
 * head span is paired with the base span its agenttrace.replay.source_span_id
 * names. Otherwise spans are paired by their path from the root, each step
 * "kind:name#n" (the n-th sibling of that kind and name), so the third
 * "tool:search" under "agent:plan" pairs with the third one there.
 *
 * Rows form one tree: a pair sits under the pair of its head parent (its
 * base parent when it has no head span), so rows only in head sit under
 * their head parent. Siblings come in head order, with rows only in base
 * placed among them by base order. Everything is linear but the sort of
 * each side's spans: O(n log n).
 */

interface Node {
  span: DiffSpan;
  parent: Node | undefined;
  children: Node[];
}

interface Pair {
  base: Node | undefined;
  head: Node | undefined;
  children: Pair[];
}

/**
 * The spans as a forest. A span whose parent is missing is a root, after
 * the true roots; so is one caught in a parent cycle, which no root
 * reaches.
 */
function buildForest(spans: readonly DiffSpan[]): { roots: Node[]; preorder: Node[] } {
  const sorted = [...spans].sort(compareSpans);
  const nodes = new Map<string, Node>();
  for (const span of sorted) {
    if (!nodes.has(span.spanId)) {
      nodes.set(span.spanId, { span, parent: undefined, children: [] });
    }
  }
  const roots: Node[] = [];
  const orphans: Node[] = [];
  for (const node of nodes.values()) {
    const { parentSpanId } = node.span;
    const parent = parentSpanId === null ? undefined : nodes.get(parentSpanId);
    if (parentSpanId === null) {
      roots.push(node);
    } else if (parent === undefined || parent === node) {
      orphans.push(node);
    } else {
      node.parent = parent;
      parent.children.push(node);
    }
  }

  const preorder: Node[] = [];
  const visited = new Set<Node>();
  const walk = (start: Node) => {
    const stack = [start];
    while (stack.length > 0) {
      const node = stack.pop() as Node;
      if (visited.has(node)) {
        continue;
      }
      visited.add(node);
      preorder.push(node);
      for (let index = node.children.length - 1; index >= 0; index -= 1) {
        stack.push(node.children[index] as Node);
      }
    }
  };
  const forest = [...roots, ...orphans];
  forest.forEach(walk);
  // Spans in a parent cycle: cut each cycle at its first span.
  for (const node of nodes.values()) {
    if (!visited.has(node)) {
      const parent = node.parent;
      if (parent !== undefined) {
        parent.children.splice(parent.children.indexOf(node), 1);
      }
      node.parent = undefined;
      forest.push(node);
      walk(node);
    }
  }
  return { roots: forest, preorder };
}

/** Each node's path key, interned to a number: equal paths, equal numbers. */
function pathKeys(
  roots: readonly Node[],
  preorder: readonly Node[],
  interned: Map<string, number>,
): Map<Node, number> {
  const keys = new Map<Node, number>();
  const intern = (text: string): number => {
    let id = interned.get(text);
    if (id === undefined) {
      id = interned.size;
      interned.set(text, id);
    }
    return id;
  };
  const keySiblings = (siblings: readonly Node[], parentKey: number) => {
    const seen = new Map<string, number>();
    for (const node of siblings) {
      const step = `${node.span.kind}:${node.span.name}`;
      const occurrence = seen.get(step) ?? 0;
      seen.set(step, occurrence + 1);
      keys.set(node, intern(`${parentKey}\u0000${step}#${occurrence}`));
    }
  };
  keySiblings(roots, -1);
  for (const node of preorder) {
    keySiblings(node.children, keys.get(node) as number);
  }
  return keys;
}

function brief(span: DiffSpan): SpanBrief {
  return {
    spanId: span.spanId,
    parentSpanId: span.parentSpanId,
    name: span.name,
    kind: span.kind,
    status: span.status,
    startTime: span.startTime,
    endTime: span.endTime,
    durationMs: span.durationMs,
    sequence: span.sequence,
    error:
      span.status === "error" || span.errorType !== null || span.errorMessage !== null
        ? { type: span.errorType, message: span.errorMessage }
        : null,
    model: span.model,
    provider: span.provider,
    inputTokens: span.inputTokens,
    outputTokens: span.outputTokens,
    costUsd: span.costUsd,
    costSource: span.costSource,
    hasInput: span.inputHash !== null,
    hasOutput: span.outputHash !== null,
    replayMode: span.replayMode,
  };
}

/**
 * What differs. A payload is compared only when both sides recorded it,
 * and so is the model: "not recorded" is not a difference.
 */
function compare(base: DiffSpan, head: DiffSpan): DiffChange[] {
  const changes: DiffChange[] = [];
  if (base.name !== head.name) {
    changes.push("name");
  }
  if (base.status !== head.status) {
    changes.push("status");
  }
  if (base.errorType !== head.errorType || base.errorMessage !== head.errorMessage) {
    changes.push("error");
  }
  if (base.inputHash !== null && head.inputHash !== null && base.inputHash !== head.inputHash) {
    changes.push("input");
  }
  if (base.outputHash !== null && head.outputHash !== null && base.outputHash !== head.outputHash) {
    changes.push("output");
  }
  if (base.model !== null && head.model !== null && base.model !== head.model) {
    changes.push("model");
  }
  return changes;
}

/** Rounds away binary noise from sums of decimal costs. */
function roundCost(value: number): number {
  return Math.round(value * 1e8) / 1e8;
}

function difference(head: number | null, base: number | null, cost = false): number | null {
  if (head === null || base === null) {
    return null;
  }
  return cost ? roundCost(head - base) : head - base;
}

const NO_NUMBERS: DiffNumbers = {
  durationMs: null,
  inputTokens: null,
  outputTokens: null,
  costUsd: null,
  costSource: null,
};

/** A cost worked out from `sources`: estimated when any of them is; null with no cost. */
function sourceOf(costUsd: number | null, ...sources: Array<CostSource | null>): CostSource | null {
  if (costUsd === null) {
    return null;
  }
  return sources.includes("estimated") ? "estimated" : "reported";
}

function deltas(base: DiffSpan, head: DiffSpan): DiffNumbers {
  const costUsd = difference(head.costUsd, base.costUsd, true);
  return {
    durationMs: head.durationMs - base.durationMs,
    inputTokens: difference(head.inputTokens, base.inputTokens),
    outputTokens: difference(head.outputTokens, base.outputTokens),
    costUsd,
    costSource: sourceOf(costUsd, base.costSource, head.costSource),
  };
}

function traceNumbers(source: DiffSource): DiffNumbers {
  const { trace } = source;
  return {
    durationMs: trace.durationMs,
    inputTokens: trace.inputTokens,
    outputTokens: trace.outputTokens,
    costUsd: trace.costUsd,
    costSource: trace.costSource,
  };
}

/** Pairs head spans with base spans, as described above. */
function align(
  relation: DiffRelation,
  base: { roots: Node[]; preorder: Node[] },
  head: { roots: Node[]; preorder: Node[] },
): Map<Node, Node> {
  const headToBase = new Map<Node, Node>();
  const taken = new Set<Node>();
  if (relation === "replay") {
    const byId = new Map(base.preorder.map((node) => [node.span.spanId, node]));
    for (const node of head.preorder) {
      const sourceId = node.span.replaySourceSpanId;
      const match = sourceId === null ? undefined : byId.get(sourceId);
      if (match !== undefined && !taken.has(match)) {
        headToBase.set(node, match);
        taken.add(match);
      }
    }
    return headToBase;
  }

  const interned = new Map<string, number>();
  const baseKeys = pathKeys(base.roots, base.preorder, interned);
  const headKeys = pathKeys(head.roots, head.preorder, interned);
  const byKey = new Map<number, Node>();
  for (const [node, key] of baseKeys) {
    byKey.set(key, node);
  }
  for (const node of head.preorder) {
    const match = byKey.get(headKeys.get(node) as number);
    if (match !== undefined && !taken.has(match)) {
      headToBase.set(node, match);
      taken.add(match);
    }
  }
  return headToBase;
}

/** The pairs as a tree: see the module comment. */
function pairTree(
  base: { roots: Node[]; preorder: Node[] },
  head: { roots: Node[]; preorder: Node[] },
  headToBase: Map<Node, Node>,
): Pair[] {
  const pairOfHead = new Map<Node, Pair>();
  const pairOfBase = new Map<Node, Pair>();
  for (const node of head.preorder) {
    const match = headToBase.get(node);
    const pair: Pair = { base: match, head: node, children: [] };
    pairOfHead.set(node, pair);
    if (match !== undefined) {
      pairOfBase.set(match, pair);
    }
  }
  for (const node of base.preorder) {
    if (!pairOfBase.has(node)) {
      pairOfBase.set(node, { base: node, head: undefined, children: [] });
    }
  }

  /** Siblings in head order, base-only ones placed among them by base order. */
  const siblings = (headNodes: readonly Node[], baseNodes: readonly Node[]): Pair[] => {
    const position = new Map(baseNodes.map((node, index) => [node, index]));
    const baseOnly = baseNodes.filter((node) => (pairOfBase.get(node) as Pair).head === undefined);
    const result: Pair[] = [];
    let next = 0;
    for (const node of headNodes) {
      const pair = pairOfHead.get(node) as Pair;
      const index = pair.base === undefined ? undefined : position.get(pair.base);
      if (index !== undefined) {
        while (next < baseOnly.length && (position.get(baseOnly[next] as Node) as number) < index) {
          result.push(pairOfBase.get(baseOnly[next] as Node) as Pair);
          next += 1;
        }
      }
      result.push(pair);
    }
    for (; next < baseOnly.length; next += 1) {
      result.push(pairOfBase.get(baseOnly[next] as Node) as Pair);
    }
    return result;
  };

  const childrenOf = (pair: Pair): Pair[] =>
    siblings(pair.head?.children ?? [], pair.base?.children ?? []);
  const roots = siblings(head.roots, base.roots);
  const stack = [...roots];
  while (stack.length > 0) {
    const pair = stack.pop() as Pair;
    pair.children = childrenOf(pair);
    stack.push(...pair.children);
  }
  return roots;
}

/** a + b, where null is "not recorded": null only while nothing was. */
function plusRecorded(sum: number | null, value: number | null): number | null {
  return value === null ? sum : (sum ?? 0) + value;
}

function rowKey(pair: Pair): string {
  return `${pair.base?.span.spanId ?? "-"}:${pair.head?.span.spanId ?? "-"}`;
}

const DIFFERING: ReadonlySet<DiffState> = new Set<DiffState>(["changed", "added", "removed"]);

export function diffTraces(base: DiffSource, head: DiffSource): TraceDiff {
  const relation: DiffRelation =
    head.trace.replayOf?.traceId === base.trace.traceId ? "replay" : "unrelated";
  const baseForest = buildForest(base.spans);
  const headForest = buildForest(head.spans);
  const roots = pairTree(baseForest, headForest, align(relation, baseForest, headForest));

  const counts: Record<DiffState, number> = {
    same: 0,
    changed: 0,
    added: 0,
    removed: 0,
    cached: 0,
    skipped: 0,
  };
  // What the served steps spent in the recording. Usage that no counted
  // span recorded stays null, as in a trace's totals: unknown, not zero.
  let savedDurationMs = 0;
  let savedInputTokens: number | null = null;
  let savedOutputTokens: number | null = null;
  let savedCostUsd: number | null = null;
  const savedCostSources: Array<CostSource | null> = [];
  const rows: DiffRow[] = [];
  const parentIndex: number[] = [];

  // Pre-order, iteratively: a deep trace must not overflow the stack.
  const stack: Array<{ pair: Pair; depth: number; parent: number; underCached: boolean }> = roots
    .map((pair) => ({ pair, depth: 0, parent: -1, underCached: false }))
    .reverse();
  while (stack.length > 0) {
    const { pair, depth, parent, underCached } = stack.pop() as (typeof stack)[number];
    const baseSpan = pair.base?.span;
    const headSpan = pair.head?.span;
    let state: DiffState;
    let changes: DiffChange[] = [];
    let rowDeltas = NO_NUMBERS;
    if (baseSpan !== undefined && headSpan !== undefined) {
      changes = compare(baseSpan, headSpan);
      rowDeltas = deltas(baseSpan, headSpan);
      state = headSpan.replayMode === "cached" ? "cached" : changes.length > 0 ? "changed" : "same";
    } else if (headSpan !== undefined) {
      state = "added";
    } else {
      state = underCached ? "skipped" : "removed";
    }
    counts[state] += 1;

    if (baseSpan !== undefined && (state === "cached" || state === "skipped")) {
      if (state === "cached") {
        savedDurationMs += baseSpan.durationMs;
      }
      savedInputTokens = plusRecorded(savedInputTokens, baseSpan.inputTokens);
      savedOutputTokens = plusRecorded(savedOutputTokens, baseSpan.outputTokens);
      savedCostUsd = plusRecorded(savedCostUsd, baseSpan.costUsd);
      savedCostSources.push(baseSpan.costSource);
    }

    const index = rows.length;
    rows.push({
      key: rowKey(pair),
      depth,
      base: baseSpan === undefined ? null : brief(baseSpan),
      head: headSpan === undefined ? null : brief(headSpan),
      state,
      changes,
      deltas: rowDeltas,
    });
    parentIndex.push(parent);
    for (let child = pair.children.length - 1; child >= 0; child -= 1) {
      stack.push({
        pair: pair.children[child] as Pair,
        depth: depth + 1,
        parent: index,
        underCached: underCached || state === "cached",
      });
    }
  }

  // Post-order (children come after their parent in pre-order, so walk
  // backwards): whether anything below each row differs.
  const differsBelow = new Array<boolean>(rows.length).fill(false);
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const parent = parentIndex[index] as number;
    if (parent >= 0 && (differsBelow[index] === true || DIFFERING.has((rows[index] as DiffRow).state))) {
      differsBelow[parent] = true;
    }
  }
  const first = rows.findIndex((row, index) => DIFFERING.has(row.state) && differsBelow[index] !== true);

  const baseTotals = traceNumbers(base);
  const headTotals = traceNumbers(head);
  const deltaCostUsd = difference(headTotals.costUsd, baseTotals.costUsd, true);
  const savedCost = savedCostUsd === null ? null : roundCost(savedCostUsd);
  const summary: DiffSummary = {
    counts,
    totals: {
      base: baseTotals,
      head: headTotals,
      delta: {
        durationMs: difference(headTotals.durationMs, baseTotals.durationMs),
        inputTokens: difference(headTotals.inputTokens, baseTotals.inputTokens),
        outputTokens: difference(headTotals.outputTokens, baseTotals.outputTokens),
        costUsd: deltaCostUsd,
        costSource: sourceOf(deltaCostUsd, baseTotals.costSource, headTotals.costSource),
      },
    },
    saved:
      relation === "replay"
        ? {
            durationMs: savedDurationMs,
            inputTokens: savedInputTokens,
            outputTokens: savedOutputTokens,
            costUsd: savedCost,
            costSource: sourceOf(savedCost, ...savedCostSources),
          }
        : null,
    firstDivergence: first === -1 ? null : (rows[first] as DiffRow).key,
  };

  return { relation, base: base.trace, head: head.trace, summary, rows };
}
