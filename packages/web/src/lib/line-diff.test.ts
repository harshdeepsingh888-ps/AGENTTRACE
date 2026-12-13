import { describe, expect, test } from "vitest";

import { diffLines, foldUnchanged, prettyJson, sideBySide, splitLines, type LineOp } from "./line-diff";

/** "=a", "-b", "+c" per op, for compact assertions. */
function compact(ops: readonly LineOp[]): string[] {
  return ops.map((op) => `${op.type === "same" ? "=" : op.type === "removed" ? "-" : "+"}${op.text}`);
}

/** Applying the script to `before` must give `after`. */
function apply(ops: readonly LineOp[]): { before: string[]; after: string[] } {
  return {
    before: ops.filter((op) => op.type !== "added").map((op) => op.text),
    after: ops.filter((op) => op.type !== "removed").map((op) => op.text),
  };
}

describe("prettyJson", () => {
  test("sorts keys at every depth, so key order never shows as a difference", () => {
    expect(prettyJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } })).toBe(
      prettyJson({ a: { c: null, d: [3, { y: 2, z: 1 }] }, b: 1 }),
    );
    expect(prettyJson({ b: 1, a: 2 })).toBe('{\n  "a": 2,\n  "b": 1\n}');
    // Arrays keep their order: it means something.
    expect(prettyJson([2, 1])).not.toBe(prettyJson([1, 2]));
  });

  test("prints strings as JSON, with markup and control characters escaped as text", () => {
    expect(prettyJson("<img src=x onerror=alert(1)>")).toBe('"<img src=x onerror=alert(1)>"');
    expect(prettyJson("a\nb\u0000")).toBe('"a\\nb\\u0000"');
  });
});

describe("diffLines", () => {
  test("finds the shortest edit script", () => {
    const { ops, aligned } = diffLines(["a", "b", "c", "a", "b", "b", "a"], ["c", "b", "a", "b", "a", "c"]);

    expect(aligned).toBe(true);
    expect(ops.filter((op) => op.type !== "same")).toHaveLength(5);
    expect(apply(ops)).toEqual({
      before: ["a", "b", "c", "a", "b", "b", "a"],
      after: ["c", "b", "a", "b", "a", "c"],
    });
  });

  test("keeps the common prefix and suffix as they are", () => {
    expect(compact(diffLines(["{", "  x: 1", "  y: 2", "}"], ["{", "  x: 1", "  y: 3", "}"]).ops)).toEqual([
      "={",
      "=  x: 1",
      "-  y: 2",
      "+  y: 3",
      "=}",
    ]);
  });

  test("handles empty sides and identical sides", () => {
    expect(compact(diffLines([], ["a"]).ops)).toEqual(["+a"]);
    expect(compact(diffLines(["a"], []).ops)).toEqual(["-a"]);
    expect(diffLines([], []).ops).toEqual([]);
    expect(compact(diffLines(["a", "b"], ["a", "b"]).ops)).toEqual(["=a", "=b"]);
  });

  test("falls back to replacing everything when the sides are too different", () => {
    const before = Array.from({ length: 50 }, (_, index) => `old ${index}`);
    const after = Array.from({ length: 50 }, (_, index) => `new ${index}`);

    const result = diffLines(before, after, 10);

    expect(result.aligned).toBe(false);
    expect(apply(result.ops)).toEqual({ before, after });
  });

  test("two 5,000-line payloads with scattered edits diff quickly", () => {
    const before = Array.from({ length: 5000 }, (_, index) => `  "line ${index}": ${index},`);
    const after = before.map((line, index) => (index % 250 === 0 ? `${line} // edited` : line));

    const started = performance.now();
    const { ops, aligned } = diffLines(before, after);
    const elapsed = performance.now() - started;

    expect(aligned).toBe(true);
    expect(ops.filter((op) => op.type === "added")).toHaveLength(20);
    expect(apply(ops)).toEqual({ before, after });
    expect(elapsed).toBeLessThan(500);
  });

  test("splitLines keeps empty lines, and an empty text has none", () => {
    expect(splitLines("")).toEqual([]);
    expect(splitLines("a\n\nb")).toEqual(["a", "", "b"]);
  });
});

describe("sideBySide and foldUnchanged", () => {
  test("pairs removed and added lines up, and numbers each side", () => {
    const rows = sideBySide(diffLines(["a", "b", "c", "d"], ["a", "B", "C2", "x", "d"]).ops);

    expect(rows.map((row) => [row.type, row.base?.number ?? null, row.head?.number ?? null])).toEqual([
      ["same", 1, 1],
      ["changed", 2, 2],
      ["changed", 3, 3],
      ["added", null, 4],
      ["same", 4, 5],
    ]);
  });

  test("folds long unchanged runs but keeps context around each change", () => {
    const before = Array.from({ length: 20 }, (_, index) => `line ${index}`);
    const after = before.map((line, index) => (index === 10 ? "changed" : line));

    const folded = foldUnchanged(sideBySide(diffLines(before, after).ops), 2);

    expect(folded.map((row) => (row.type === "fold" ? `fold ${row.count} from ${row.from}` : row.type))).toEqual([
      "fold 8 from 0",
      "same",
      "same",
      "changed",
      "same",
      "same",
      "fold 7 from 13",
    ]);
  });

  test("leaves identical payloads unfolded: their content is what there is to see", () => {
    const lines = Array.from({ length: 30 }, (_, index) => `line ${index}`);

    expect(foldUnchanged(sideBySide(diffLines(lines, lines).ops))).toHaveLength(30);
  });
});
