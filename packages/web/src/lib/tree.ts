import type { SpanOutlineNode } from "../api/types";

/** One visible line of the span tree. */
export type TreeRow =
  | {
      type: "span";
      span: SpanOutlineNode;
      /** 0 for a root or an orphan. */
      depth: number;
      /** The span's parent in the tree, or null at the top of a section. */
      parent: SpanOutlineNode | null;
      section: "tree" | "orphans";
      hasChildren: boolean;
      expanded: boolean;
      /** 1-based position among its siblings, and their number (aria-posinset/setsize). */
      position: number;
      siblings: number;
    }
  | { type: "orphans-header"; count: number };

export type SpanRow = Extract<TreeRow, { type: "span" }>;

/**
 * The rows a user sees: each span after its parent, children only under
 * an expanded parent. Orphans (spans whose parent has not arrived) follow
 * the tree under their own header. Iterative, so a 2,000-span chain does
 * not overflow the stack.
 */
export function flattenTree(
  roots: readonly SpanOutlineNode[],
  orphans: readonly SpanOutlineNode[],
  collapsed: ReadonlySet<string>,
): TreeRow[] {
  const rows: TreeRow[] = [];

  const visit = (tops: readonly SpanOutlineNode[], section: "tree" | "orphans") => {
    type Pending = { span: SpanOutlineNode; depth: number; parent: SpanOutlineNode | null; position: number; siblings: number };
    const stack: Pending[] = [];
    const push = (spans: readonly SpanOutlineNode[], depth: number, parent: SpanOutlineNode | null) => {
      for (let index = spans.length - 1; index >= 0; index -= 1) {
        const span = spans[index];
        if (span !== undefined) {
          stack.push({ span, depth, parent, position: index + 1, siblings: spans.length });
        }
      }
    };

    push(tops, 0, null);
    for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
      const { span, depth, parent, position, siblings } = next;
      const hasChildren = span.children.length > 0;
      const expanded = hasChildren && !collapsed.has(span.spanId);
      rows.push({ type: "span", span, depth, parent, section, hasChildren, expanded, position, siblings });
      if (expanded) {
        push(span.children, depth + 1, span);
      }
    }
  };

  visit(roots, "tree");
  if (orphans.length > 0) {
    rows.push({ type: "orphans-header", count: orphans.length });
    visit(orphans, "orphans");
  }
  return rows;
}

export interface SpanIndexEntry {
  span: SpanOutlineNode;
  parent: SpanOutlineNode | null;
}

/** Every span by id, with its parent in the tree. */
export function indexSpans(
  roots: readonly SpanOutlineNode[],
  orphans: readonly SpanOutlineNode[],
): Map<string, SpanIndexEntry> {
  const index = new Map<string, SpanIndexEntry>();
  const stack: SpanIndexEntry[] = [...roots, ...orphans].map((span) => ({ span, parent: null }));
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    index.set(entry.span.spanId, entry);
    for (const child of entry.span.children) {
      stack.push({ span: child, parent: entry.span });
    }
  }
  return index;
}

/** Ids of the span's ancestors, nearest first: what must be expanded to show it. */
export function ancestorIds(index: ReadonlyMap<string, SpanIndexEntry>, spanId: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  let parent = index.get(spanId)?.parent ?? null;
  while (parent !== null && !seen.has(parent.spanId)) {
    seen.add(parent.spanId);
    ids.push(parent.spanId);
    parent = index.get(parent.spanId)?.parent ?? null;
  }
  return ids;
}

/**
 * The server's span order: startTime, then sequence (spans without one
 * last), then spanId. For spans from one SDK this is sequence order.
 */
export function compareSpans(
  a: Pick<SpanOutlineNode, "startTime" | "sequence" | "spanId">,
  b: Pick<SpanOutlineNode, "startTime" | "sequence" | "spanId">,
): number {
  if (a.startTime !== b.startTime) {
    return a.startTime < b.startTime ? -1 : 1;
  }
  if (a.sequence !== b.sequence) {
    if (a.sequence === null) return 1;
    if (b.sequence === null) return -1;
    return a.sequence - b.sequence;
  }
  return a.spanId < b.spanId ? -1 : a.spanId > b.spanId ? 1 : 0;
}

/** The first failed span in sequence order, orphans included, or null. */
export function firstError(index: ReadonlyMap<string, SpanIndexEntry>): SpanOutlineNode | null {
  let first: SpanOutlineNode | null = null;
  for (const { span } of index.values()) {
    if (span.status === "error" && (first === null || compareSpans(span, first) < 0)) {
      first = span;
    }
  }
  return first;
}

/**
 * The first span that `matches`, top to bottom as the tree lists them
 * with every branch open: each span before its children, orphans last.
 * Iterative, like flattenTree.
 */
export function firstInTreeOrder(
  roots: readonly SpanOutlineNode[],
  orphans: readonly SpanOutlineNode[],
  matches: (span: SpanOutlineNode) => boolean,
): SpanOutlineNode | null {
  const stack = [...roots, ...orphans].reverse();
  for (let span = stack.pop(); span !== undefined; span = stack.pop()) {
    if (matches(span)) {
      return span;
    }
    for (let index = span.children.length - 1; index >= 0; index -= 1) {
      const child = span.children[index];
      if (child !== undefined) {
        stack.push(child);
      }
    }
  }
  return null;
}
