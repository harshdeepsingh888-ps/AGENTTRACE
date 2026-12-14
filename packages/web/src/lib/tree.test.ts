import { describe, expect, it } from "vitest";

import { outlineSpan } from "../test/spans";
import { ancestorIds, compareSpans, firstError, firstInTreeOrder, flattenTree, indexSpans, type SpanRow } from "./tree";

function names(rows: ReturnType<typeof flattenTree>): string[] {
  return rows.map((row) => (row.type === "span" ? `${"  ".repeat(row.depth)}${row.span.name}` : "--orphans--"));
}

function sample() {
  const grandchild = outlineSpan({ spanId: "c1", name: "grandchild" });
  const child1 = outlineSpan({ spanId: "b1", name: "child 1" }, [grandchild]);
  const child2 = outlineSpan({ spanId: "b2", name: "child 2" });
  const root = outlineSpan({ spanId: "a1", name: "root" }, [child1, child2]);
  const orphan = outlineSpan({ spanId: "o1", name: "orphan", parentSpanId: "missing" }, [
    outlineSpan({ spanId: "o2", name: "orphan child" }),
  ]);
  return { roots: [root], orphans: [orphan] };
}

describe("flattenTree", () => {
  it("lists each span after its parent, depth first, orphans last", () => {
    const { roots, orphans } = sample();
    expect(names(flattenTree(roots, orphans, new Set()))).toEqual([
      "root",
      "  child 1",
      "    grandchild",
      "  child 2",
      "--orphans--",
      "orphan",
      "  orphan child",
    ]);
  });

  it("hides the children of a collapsed span, keeping the span", () => {
    const { roots, orphans } = sample();
    expect(names(flattenTree(roots, orphans, new Set(["b1", "o1"])))).toEqual([
      "root",
      "  child 1",
      "  child 2",
      "--orphans--",
      "orphan",
    ]);
    expect(names(flattenTree(roots, [], new Set(["a1"])))).toEqual(["root"]);
  });

  it("marks expansion, parents, sections and sibling positions", () => {
    const { roots, orphans } = sample();
    const rows = flattenTree(roots, orphans, new Set(["b1"])).filter(
      (row): row is SpanRow => row.type === "span",
    );
    const byId = new Map(rows.map((row) => [row.span.spanId, row]));

    expect(byId.get("a1")).toMatchObject({ hasChildren: true, expanded: true, parent: null, section: "tree" });
    expect(byId.get("b1")).toMatchObject({ hasChildren: true, expanded: false, position: 1, siblings: 2 });
    expect(byId.get("b1")?.parent?.spanId).toBe("a1");
    expect(byId.get("b2")).toMatchObject({ hasChildren: false, expanded: false, position: 2, siblings: 2 });
    expect(byId.get("o1")).toMatchObject({ section: "orphans", depth: 0 });
  });

  it("has no orphans header without orphans, and no rows without spans", () => {
    expect(flattenTree(sample().roots, [], new Set()).some((row) => row.type === "orphans-header")).toBe(false);
    expect(flattenTree([], [], new Set())).toEqual([]);
  });

  it("handles a 2,000-deep chain without recursion", () => {
    let node = outlineSpan({ spanId: "deep-1999", name: "leaf" });
    for (let depth = 1998; depth >= 0; depth -= 1) {
      node = outlineSpan({ spanId: `deep-${depth}`, name: `level ${depth}` }, [node]);
    }
    const rows = flattenTree([node], [], new Set());
    expect(rows).toHaveLength(2000);
    expect(rows.at(-1)).toMatchObject({ type: "span", depth: 1999 });
  });
});

describe("indexSpans and ancestorIds", () => {
  it("finds every span with its parent, and its ancestors nearest first", () => {
    const { roots, orphans } = sample();
    const index = indexSpans(roots, orphans);
    expect([...index.keys()].sort()).toEqual(["a1", "b1", "b2", "c1", "o1", "o2"]);
    expect(index.get("c1")?.parent?.spanId).toBe("b1");
    expect(index.get("o1")?.parent).toBeNull();
    expect(ancestorIds(index, "c1")).toEqual(["b1", "a1"]);
    expect(ancestorIds(index, "a1")).toEqual([]);
    expect(ancestorIds(index, "unknown")).toEqual([]);
  });
});

describe("compareSpans and firstError", () => {
  it("orders by start time, then sequence (missing last), then id", () => {
    const t = "2026-01-01T00:00:00.000Z";
    const later = "2026-01-01T00:00:01.000Z";
    expect(compareSpans({ startTime: t, sequence: 9, spanId: "z" }, { startTime: later, sequence: 1, spanId: "a" })).toBeLessThan(0);
    expect(compareSpans({ startTime: t, sequence: 1, spanId: "z" }, { startTime: t, sequence: 2, spanId: "a" })).toBeLessThan(0);
    expect(compareSpans({ startTime: t, sequence: null, spanId: "a" }, { startTime: t, sequence: 5, spanId: "z" })).toBeGreaterThan(0);
    expect(compareSpans({ startTime: t, sequence: null, spanId: "a" }, { startTime: t, sequence: null, spanId: "b" })).toBeLessThan(0);
  });

  it("picks the earliest failed span, orphans included", () => {
    const t0 = "2026-01-01T00:00:00.000Z";
    const t1 = "2026-01-01T00:00:01.000Z";
    const t2 = "2026-01-01T00:00:02.000Z";
    const late = outlineSpan({ spanId: "late", name: "late", status: "error", startTime: t2, sequence: 3 });
    const early = outlineSpan({ spanId: "early", name: "early", status: "error", startTime: t1, sequence: 2 });
    const root = outlineSpan({ spanId: "root", name: "root", startTime: t0, sequence: 1 }, [late]);
    expect(firstError(indexSpans([root], [early]))?.spanId).toBe("early");
    expect(firstError(indexSpans([root], []))?.spanId).toBe("late");
    expect(firstError(indexSpans([outlineSpan({ name: "fine" })], []))).toBeNull();
  });
});

describe("firstInTreeOrder", () => {
  const named = (...names: string[]) => (span: { name: string }) => names.includes(span.name);

  it("goes top to bottom as the tree lists spans: each before its children, orphans last", () => {
    const { roots, orphans } = sample();
    expect(firstInTreeOrder(roots, orphans, named("child 2", "grandchild"))?.spanId).toBe("c1");
    expect(firstInTreeOrder(roots, orphans, named("orphan child", "child 2"))?.spanId).toBe("b2");
    expect(firstInTreeOrder(roots, orphans, named("orphan child"))?.spanId).toBe("o2");
    expect(firstInTreeOrder(roots, orphans, named("nothing"))).toBeNull();
  });

  it("is the tree's order, not start time: a deep span listed first wins over a later root that started earlier", () => {
    const late = outlineSpan({ spanId: "b1", name: "late child", startTime: "2026-01-01T00:00:09.000Z" });
    const first = outlineSpan({ spanId: "a1", name: "first", startTime: "2026-01-01T00:00:00.000Z" }, [late]);
    const second = outlineSpan({ spanId: "a2", name: "second", startTime: "2026-01-01T00:00:05.000Z" });
    expect(firstInTreeOrder([first, second], [], named("late child", "second"))?.spanId).toBe("b1");
  });

  it("does not overflow the stack on a 5,000-span chain", () => {
    let chain = outlineSpan({ spanId: "z", name: "bottom" });
    for (let depth = 0; depth < 5000; depth += 1) {
      chain = outlineSpan({ spanId: `s${depth}`, name: "link" }, [chain]);
    }
    expect(firstInTreeOrder([chain], [], named("bottom"))?.spanId).toBe("z");
  });
});
