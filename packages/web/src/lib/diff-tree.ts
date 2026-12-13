import type { DiffRow, DiffState } from "../api/types";

/**
 * The diff's rows arrive flattened in tree order with a depth each. This
 * recovers the tree (parent, children, position among siblings) in one
 * pass, and lists the rows a user sees with some branches collapsed.
 */

export interface DiffTreeIndex {
  rows: readonly DiffRow[];
  /** Index of each row's parent row, -1 for a top-level row. */
  parent: Int32Array;
  hasChildren: Uint8Array;
  /** 1-based position among siblings, and their number. */
  position: Int32Array;
  siblings: Int32Array;
  indexByKey: Map<string, number>;
}

export function indexDiffRows(rows: readonly DiffRow[]): DiffTreeIndex {
  const parent = new Int32Array(rows.length).fill(-1);
  const hasChildren = new Uint8Array(rows.length);
  const position = new Int32Array(rows.length);
  const siblings = new Int32Array(rows.length);
  const indexByKey = new Map<string, number>();
  const childCount = new Map<number, number>();

  const open: number[] = [];
  rows.forEach((row, index) => {
    indexByKey.set(row.key, index);
    // A depth that skips levels (never sent by the server) hangs off the
    // nearest shallower row.
    while (open.length > 0 && (rows[open[open.length - 1] as number] as DiffRow).depth >= row.depth) {
      open.pop();
    }
    const up = open.length === 0 ? -1 : (open[open.length - 1] as number);
    parent[index] = up;
    if (up !== -1) {
      hasChildren[up] = 1;
    }
    const count = (childCount.get(up) ?? 0) + 1;
    childCount.set(up, count);
    position[index] = count;
    open.push(index);
  });
  rows.forEach((_, index) => {
    siblings[index] = childCount.get(parent[index] as number) ?? 1;
  });
  return { rows, parent, hasChildren, position, siblings, indexByKey };
}

export interface VisibleDiffRow {
  row: DiffRow;
  /** The row's index in the diff. */
  index: number;
  /** Depth in the tree: level - 1. */
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
  position: number;
  siblings: number;
  /** Key of the parent row, null at the top. */
  parentKey: string | null;
}

/** The rows on screen: every row whose ancestors are all expanded. */
export function visibleDiffRows(index: DiffTreeIndex, collapsed: ReadonlySet<string>): VisibleDiffRow[] {
  const visible: VisibleDiffRow[] = [];
  let hiddenBelowDepth = Number.POSITIVE_INFINITY;
  index.rows.forEach((row, at) => {
    if (row.depth > hiddenBelowDepth) {
      return;
    }
    hiddenBelowDepth = Number.POSITIVE_INFINITY;
    const hasChildren = index.hasChildren[at] === 1;
    const expanded = hasChildren && !collapsed.has(row.key);
    const up = index.parent[at] as number;
    visible.push({
      row,
      index: at,
      depth: row.depth,
      hasChildren,
      expanded,
      position: index.position[at] as number,
      siblings: index.siblings[at] as number,
      parentKey: up === -1 ? null : (index.rows[up] as DiffRow).key,
    });
    if (hasChildren && !expanded) {
      hiddenBelowDepth = row.depth;
    }
  });
  return visible;
}

/** Keys of the row's ancestors, nearest first. */
export function ancestorKeys(index: DiffTreeIndex, key: string): string[] {
  const keys: string[] = [];
  const at = index.indexByKey.get(key);
  if (at === undefined) {
    return keys;
  }
  for (let up = index.parent[at] as number; up !== -1; up = index.parent[up] as number) {
    keys.push((index.rows[up] as DiffRow).key);
  }
  return keys;
}

export const STATE_LABELS: Record<DiffState, string> = {
  same: "same",
  changed: "changed",
  added: "only in head",
  removed: "only in base",
  cached: "served from recording",
  skipped: "skipped",
};

/** The span a row is named after: head's, or base's when only base has one. */
export function rowName(row: DiffRow): string {
  return (row.head ?? row.base)?.name ?? "(unknown span)";
}
