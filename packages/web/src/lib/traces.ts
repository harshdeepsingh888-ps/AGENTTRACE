import type { TraceSummary } from "../api/types";

/** Newest first, the server's order: startTime descending, then traceId descending. */
export function compareNewestFirst(a: TraceSummary, b: TraceSummary): number {
  if (a.startTime !== b.startTime) {
    return a.startTime < b.startTime ? 1 : -1;
  }
  return a.traceId < b.traceId ? 1 : a.traceId > b.traceId ? -1 : 0;
}

/**
 * The list while Live is on: the polled first page merged into the pages
 * already loaded. A trace in both keeps whichever copy is newer by
 * updatedAt (the polled one on a tie), since late spans change its counts
 * and even its start time; traces only in the poll are new and sort to the
 * top. Re-sorting keeps the server's order when a late span moves a
 * trace's start earlier.
 */
export function mergeTraces(
  polled: readonly TraceSummary[],
  loaded: readonly TraceSummary[],
): TraceSummary[] {
  const byId = new Map<string, TraceSummary>();
  for (const trace of loaded) {
    byId.set(trace.traceId, trace);
  }
  for (const trace of polled) {
    const existing = byId.get(trace.traceId);
    if (existing === undefined || existing.updatedAt <= trace.updatedAt) {
      byId.set(trace.traceId, trace);
    }
  }
  return [...byId.values()].sort(compareNewestFirst);
}
