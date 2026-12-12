import { describe, expect, test } from "vitest";

import { traceSummary } from "../test/helpers";
import { mergeTraces } from "./traces";

const ids = (traces: Array<{ traceId: string }>) => traces.map((trace) => trace.traceId);

describe("mergeTraces", () => {
  const a = traceSummary({ traceId: "a".repeat(32), startTime: "2026-01-01T00:00:01.000Z" });
  const b = traceSummary({ traceId: "b".repeat(32), startTime: "2026-01-01T00:00:02.000Z" });
  const c = traceSummary({ traceId: "c".repeat(32), startTime: "2026-01-01T00:00:03.000Z" });

  test("new traces from the poll go on top, newest first", () => {
    expect(ids(mergeTraces([c, b], [b, a]))).toEqual(ids([c, b, a]));
  });

  test("a trace in both keeps the newer copy by updatedAt", () => {
    const stale = { ...b, spanCount: 3, updatedAt: "2026-01-01T00:00:05.000Z" };
    const fresh = { ...b, spanCount: 5, updatedAt: "2026-01-01T00:00:09.000Z" };

    expect(mergeTraces([fresh], [stale])[0]?.spanCount).toBe(5);
    // An old poll must not overwrite a newer page (Live was turned off, then the list refetched).
    expect(mergeTraces([stale], [fresh])[0]?.spanCount).toBe(5);
  });

  test("a trace whose start moved earlier is re-sorted, without duplicates", () => {
    const moved = { ...c, startTime: "2026-01-01T00:00:00.500Z", updatedAt: "2026-02-01T00:00:00.000Z" };

    expect(ids(mergeTraces([moved], [c, b, a]))).toEqual(ids([b, a, moved]));
  });

  test("equal start times are ordered by trace id, descending, as the server does", () => {
    const x = { ...a, traceId: "1".repeat(32) };
    const y = { ...a, traceId: "2".repeat(32) };

    expect(ids(mergeTraces([x], [y]))).toEqual(ids([y, x]));
  });
});
