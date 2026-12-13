import { describe, expect, it } from "vitest";

import { axisTicks, barLayout, isOutsideParent, MIN_BAR_WIDTH_PCT, timeWindow } from "./waterfall";

const at = (ms: number) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();
const span = (start: number, end: number) => ({ startTime: at(start), endTime: at(end) });

describe("timeWindow", () => {
  it("runs from the trace start for its duration", () => {
    expect(timeWindow(at(0), at(2000))).toEqual({ startMs: Date.UTC(2026, 0, 1), durationMs: 2000 });
  });

  it("never has a negative duration", () => {
    expect(timeWindow(at(500), at(0)).durationMs).toBe(0);
  });
});

describe("barLayout", () => {
  const window = timeWindow(at(0), at(1000));

  it("places a bar at (start − trace start) / duration with width duration / trace duration", () => {
    expect(barLayout(span(250, 750), window)).toEqual({ leftPct: 25, widthPct: 50 });
  });

  it("gives the root the full width", () => {
    expect(barLayout(span(0, 1000), window)).toEqual({ leftPct: 0, widthPct: 100 });
  });

  it("gives a zero-length span the minimum width", () => {
    expect(barLayout(span(400, 400), window)).toEqual({ leftPct: 40, widthPct: MIN_BAR_WIDTH_PCT });
  });

  it("keeps a minimum-width bar at the very end inside the timeline", () => {
    const bar = barLayout(span(1000, 1000), window);
    expect(bar.leftPct + bar.widthPct).toBeCloseTo(100);
    expect(bar.widthPct).toBe(MIN_BAR_WIDTH_PCT);
  });

  it("puts every bar at the start when the trace has zero duration", () => {
    const zero = timeWindow(at(0), at(0));
    expect(barLayout(span(0, 0), zero)).toEqual({ leftPct: 0, widthPct: MIN_BAR_WIDTH_PCT });
  });

  it("clamps a span that starts before or ends after the trace", () => {
    expect(barLayout(span(-500, 500), window)).toEqual({ leftPct: 0, widthPct: 50 });
    expect(barLayout(span(500, 1500), window)).toEqual({ leftPct: 50, widthPct: 50 });
    expect(barLayout(span(2000, 3000), window)).toEqual({
      leftPct: 100 - MIN_BAR_WIDTH_PCT,
      widthPct: MIN_BAR_WIDTH_PCT,
    });
  });

  it("falls back to the start for unparsable times", () => {
    expect(barLayout({ startTime: "nope", endTime: at(10) }, window)).toEqual({
      leftPct: 0,
      widthPct: MIN_BAR_WIDTH_PCT,
    });
  });

  it("honours a custom minimum width", () => {
    expect(barLayout(span(100, 100), window, 2).widthPct).toBe(2);
  });
});

describe("isOutsideParent", () => {
  const parent = span(100, 900);

  it("is false for a span inside its parent, and for a root", () => {
    expect(isOutsideParent(span(100, 900), parent)).toBe(false);
    expect(isOutsideParent(span(200, 300), parent)).toBe(false);
    expect(isOutsideParent(span(0, 5000), null)).toBe(false);
  });

  it("is true for a span that starts before or ends after its parent", () => {
    expect(isOutsideParent(span(50, 300), parent)).toBe(true);
    expect(isOutsideParent(span(800, 950), parent)).toBe(true);
  });
});

describe("axisTicks", () => {
  it("splits the duration evenly", () => {
    expect(axisTicks(1000)).toEqual([0, 250, 500, 750, 1000]);
  });

  it("has one tick for a zero-duration trace", () => {
    expect(axisTicks(0)).toEqual([0]);
  });
});
