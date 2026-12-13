import type { JsonValue } from "../api/types";

/**
 * A line diff for comparing two payloads side by side, with no
 * dependency: the common prefix and suffix are trimmed, then Myers'
 * O((N+M)·D) algorithm aligns what is left. Two payloads too different to
 * align cheaply (more than MAX_EDITS edits, or very long) fall back to
 * "every line removed, every line added", flagged as not aligned.
 */

/** JSON with object keys sorted, two-space indented: equal values print equally. */
export function prettyJson(value: JsonValue): string {
  return JSON.stringify(sortKeys(value), null, 2);
}

function sortKeys(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value !== null && typeof value === "object") {
    const sorted: { [key: string]: JsonValue } = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortKeys(value[key] as JsonValue);
    }
    return sorted;
  }
  return value;
}

export type LineOpType = "same" | "removed" | "added";

export interface LineOp {
  type: LineOpType;
  text: string;
}

export interface LineDiff {
  ops: LineOp[];
  /** False when the sides were too different to align line by line. */
  aligned: boolean;
}

export const MAX_EDITS = 1000;
export const MAX_ALIGNED_LINES = 20_000;

export function splitLines(text: string): string[] {
  return text === "" ? [] : text.split("\n");
}

export function diffLines(
  before: readonly string[],
  after: readonly string[],
  maxEdits: number = MAX_EDITS,
): LineDiff {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    start += 1;
  }
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore -= 1;
    endAfter -= 1;
  }

  const same = (lines: readonly string[]): LineOp[] => lines.map((text) => ({ type: "same", text }));
  const head = same(before.slice(0, start));
  const tail = same(before.slice(endBefore));
  const a = before.slice(start, endBefore);
  const b = after.slice(start, endAfter);

  const middle =
    a.length > MAX_ALIGNED_LINES || b.length > MAX_ALIGNED_LINES ? null : myers(a, b, maxEdits);
  if (middle === null) {
    return {
      ops: [
        ...head,
        ...a.map((text): LineOp => ({ type: "removed", text })),
        ...b.map((text): LineOp => ({ type: "added", text })),
        ...tail,
      ],
      aligned: false,
    };
  }
  return { ops: [...head, ...middle, ...tail], aligned: true };
}

/** V for diagonals -d..d after round d of Myers' algorithm. */
interface Round {
  d: number;
  x: Int32Array;
}

/** The shortest edit script from `a` to `b`, or null past `maxEdits` edits. */
function myers(a: readonly string[], b: readonly string[], maxEdits: number): LineOp[] | null {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  if (max === 0) {
    return [];
  }
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const rounds: Round[] = [];
  const limit = Math.min(max, maxEdits);

  for (let d = 0; d <= limit; d += 1) {
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && (v[offset + k - 1] as number) < (v[offset + k + 1] as number))
          ? (v[offset + k + 1] as number)
          : (v[offset + k - 1] as number) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        rounds.push({ d, x: v.slice(offset - d, offset + d + 1) });
        return backtrack(a, b, rounds);
      }
    }
    rounds.push({ d, x: v.slice(offset - d, offset + d + 1) });
  }
  return null;
}

function backtrack(a: readonly string[], b: readonly string[], rounds: readonly Round[]): LineOp[] {
  const ops: LineOp[] = [];
  let x = a.length;
  let y = b.length;
  const at = (round: Round, k: number) => round.x[k + round.d] as number;

  for (let d = rounds.length - 1; d > 0; d -= 1) {
    const previous = rounds[d - 1] as Round;
    const k = x - y;
    const down = k === -d || (k !== d && at(previous, k - 1) < at(previous, k + 1));
    const previousK = down ? k + 1 : k - 1;
    const previousX = at(previous, previousK);
    const previousY = previousX - previousK;
    while (x > previousX && y > previousY) {
      x -= 1;
      y -= 1;
      ops.push({ type: "same", text: a[x] as string });
    }
    if (down) {
      y -= 1;
      ops.push({ type: "added", text: b[y] as string });
    } else {
      x -= 1;
      ops.push({ type: "removed", text: a[x] as string });
    }
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    ops.push({ type: "same", text: a[x] as string });
  }
  return ops.reverse();
}

export interface SideLine {
  /** 1-based line number on its side. */
  number: number;
  text: string;
}

export interface LineRow {
  type: "same" | "changed" | "removed" | "added";
  base: SideLine | null;
  head: SideLine | null;
}

/** `count` unchanged rows, from row `from` of the unfolded rows, shown as one. */
export interface FoldRow {
  type: "fold";
  count: number;
  from: number;
}

export type SideBySideRow = LineRow | FoldRow;

/**
 * The ops as rows of two columns. A run of removed and added lines between
 * unchanged ones is paired up line by line ("changed"); what is left over
 * is removed or added.
 */
export function sideBySide(ops: readonly LineOp[]): LineRow[] {
  const rows: LineRow[] = [];
  let baseNumber = 0;
  let headNumber = 0;
  let index = 0;
  while (index < ops.length) {
    const op = ops[index] as LineOp;
    if (op.type === "same") {
      baseNumber += 1;
      headNumber += 1;
      rows.push({
        type: "same",
        base: { number: baseNumber, text: op.text },
        head: { number: headNumber, text: op.text },
      });
      index += 1;
      continue;
    }
    const removed: string[] = [];
    const added: string[] = [];
    while (index < ops.length && (ops[index] as LineOp).type !== "same") {
      const change = ops[index] as LineOp;
      (change.type === "removed" ? removed : added).push(change.text);
      index += 1;
    }
    for (let line = 0; line < Math.max(removed.length, added.length); line += 1) {
      const baseText = removed[line];
      const headText = added[line];
      const base = baseText === undefined ? null : { number: (baseNumber += 1), text: baseText };
      const head = headText === undefined ? null : { number: (headNumber += 1), text: headText };
      const type = base !== null && head !== null ? "changed" : base !== null ? "removed" : "added";
      rows.push({ type, base, head });
    }
  }
  return rows;
}

/**
 * Unchanged runs longer than 2 × context + 1 rows folded to `context` rows
 * either side of a fold row. Rows with no change at all are left as they
 * are: then the content itself is what there is to see.
 */
export function foldUnchanged(rows: readonly LineRow[], context = 3): SideBySideRow[] {
  if (rows.every((row) => row.type === "same")) {
    return [...rows];
  }
  const folded: SideBySideRow[] = [];
  let index = 0;
  while (index < rows.length) {
    if ((rows[index] as LineRow).type !== "same") {
      folded.push(rows[index] as LineRow);
      index += 1;
      continue;
    }
    let end = index;
    while (end < rows.length && (rows[end] as LineRow).type === "same") {
      end += 1;
    }
    const keepBefore = index === 0 ? 0 : context;
    const keepAfter = end === rows.length ? 0 : context;
    const hidden = end - index - keepBefore - keepAfter;
    if (hidden > 1) {
      folded.push(...rows.slice(index, index + keepBefore));
      folded.push({ type: "fold", count: hidden, from: index + keepBefore });
      folded.push(...rows.slice(end - keepAfter, end));
    } else {
      folded.push(...rows.slice(index, end));
    }
    index = end;
  }
  return folded;
}
