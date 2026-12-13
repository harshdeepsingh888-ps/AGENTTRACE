import { describe, expect, test } from "vitest";

import type { DiffRow } from "../api/types";
import { ancestorKeys, indexDiffRows, visibleDiffRows } from "./diff-tree";

function row(key: string, depth: number): DiffRow {
  return {
    key,
    depth,
    base: null,
    head: null,
    state: "same",
    changes: [],
    deltas: { durationMs: null, inputTokens: null, outputTokens: null, costUsd: null },
  };
}

// a
//   b
//     c
//   d
// e
const ROWS = [row("a", 0), row("b", 1), row("c", 2), row("d", 1), row("e", 0)];

describe("the diff tree", () => {
  test("recovers parents, children and sibling positions from depths", () => {
    const index = indexDiffRows(ROWS);

    expect([...index.parent]).toEqual([-1, 0, 1, 0, -1]);
    expect([...index.hasChildren]).toEqual([1, 1, 0, 0, 0]);
    expect([...index.position]).toEqual([1, 1, 1, 2, 2]);
    expect([...index.siblings]).toEqual([2, 2, 1, 2, 2]);
  });

  test("hides the rows under a collapsed row", () => {
    const index = indexDiffRows(ROWS);

    expect(visibleDiffRows(index, new Set()).map((visible) => visible.row.key)).toEqual(["a", "b", "c", "d", "e"]);
    expect(visibleDiffRows(index, new Set(["b"])).map((visible) => visible.row.key)).toEqual(["a", "b", "d", "e"]);
    expect(visibleDiffRows(index, new Set(["a"])).map((visible) => visible.row.key)).toEqual(["a", "e"]);
    const [a, b] = visibleDiffRows(index, new Set(["b"]));
    expect(a).toMatchObject({ hasChildren: true, expanded: true, parentKey: null });
    expect(b).toMatchObject({ hasChildren: true, expanded: false, parentKey: "a" });
  });

  test("lists a row's ancestors, nearest first", () => {
    const index = indexDiffRows(ROWS);

    expect(ancestorKeys(index, "c")).toEqual(["b", "a"]);
    expect(ancestorKeys(index, "e")).toEqual([]);
    expect(ancestorKeys(index, "nope")).toEqual([]);
  });

  test("a 10,000-deep chain indexes without recursion", () => {
    const chain = Array.from({ length: 10_000 }, (_, depth) => row(`r${depth}`, depth));
    const index = indexDiffRows(chain);

    expect(ancestorKeys(index, "r9999")).toHaveLength(9999);
    expect(visibleDiffRows(index, new Set(["r5000"]))).toHaveLength(5001);
  });
});
