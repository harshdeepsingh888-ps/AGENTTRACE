/**
 * Where a span's bar sits on the trace timeline, in percent of the trace's
 * width. The trace runs from its earliest span start to its latest span
 * end, so every span normally fits; the clamping below only matters for
 * inconsistent data (a summary older than its spans, clock skew).
 */

export interface TimeWindow {
  startMs: number;
  durationMs: number;
}

export interface BarLayout {
  /** Distance from the trace start, 0–100. */
  leftPct: number;
  /** At least the minimum width, and never past the right edge. */
  widthPct: number;
}

/** The narrowest visible bar, in percent: zero-length spans still show. */
export const MIN_BAR_WIDTH_PCT = 0.5;

export function timeWindow(startTime: string, endTime: string): TimeWindow {
  const startMs = Date.parse(startTime);
  const endMs = Date.parse(endTime);
  return { startMs, durationMs: Math.max(0, endMs - startMs) };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * left = (span start − trace start) / trace duration, width = span
 * duration / trace duration, both as percentages. A trace of zero
 * duration puts every bar at the start with the minimum width.
 */
export function barLayout(
  span: { startTime: string; endTime: string },
  window: TimeWindow,
  minWidthPct = MIN_BAR_WIDTH_PCT,
): BarLayout {
  const startMs = Date.parse(span.startTime);
  const endMs = Date.parse(span.endTime);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || window.durationMs <= 0) {
    return { leftPct: 0, widthPct: minWidthPct };
  }

  const startPct = clamp(((startMs - window.startMs) / window.durationMs) * 100, 0, 100);
  const endPct = clamp(((endMs - window.startMs) / window.durationMs) * 100, 0, 100);
  const widthPct = Math.max(endPct - startPct, minWidthPct);
  // A minimum-width bar at the very end is moved left to stay inside.
  const leftPct = Math.min(startPct, 100 - widthPct);
  return { leftPct, widthPct };
}

/**
 * Whether a span starts before its parent or ends after it. That happens
 * with async work the parent did not await, or with clocks that disagree,
 * and is worth pointing out while debugging.
 */
export function isOutsideParent(
  span: { startTime: string; endTime: string },
  parent: { startTime: string; endTime: string } | null,
): boolean {
  if (parent === null) {
    return false;
  }
  return (
    Date.parse(span.startTime) < Date.parse(parent.startTime) ||
    Date.parse(span.endTime) > Date.parse(parent.endTime)
  );
}

/** Evenly spaced axis labels: offsets from the trace start, in ms. */
export function axisTicks(durationMs: number, count = 4): number[] {
  if (durationMs <= 0) {
    return [0];
  }
  return Array.from({ length: count + 1 }, (_, index) => (durationMs * index) / count);
}
