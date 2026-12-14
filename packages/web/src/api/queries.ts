import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";

import { useApiClient } from "../connection/ConnectionProvider";
import type { SpanStatus } from "./types";

export const TRACE_PAGE_SIZE = 50;
export const LIVE_POLL_MS = 3000;

export interface TraceListFilter {
  status: SpanStatus | null;
  q: string;
}

/** Every key starts with the server URL, so two connections never share data. */
export const queryKeys = {
  traceList: (baseUrl: string, filter: TraceListFilter) =>
    ["traces", baseUrl, "list", filter.status, filter.q] as const,
  traceListHead: (baseUrl: string, filter: TraceListFilter) =>
    ["traces", baseUrl, "head", filter.status, filter.q] as const,
  traceOutline: (baseUrl: string, traceId: string) =>
    ["traces", baseUrl, "outline", traceId] as const,
  span: (baseUrl: string, traceId: string, spanId: string) =>
    ["traces", baseUrl, "span", traceId, spanId] as const,
  replays: (baseUrl: string, traceId: string) => ["traces", baseUrl, "replays", traceId] as const,
  diff: (baseUrl: string, base: string, head: string) => ["traces", baseUrl, "diff", base, head] as const,
  pricing: (baseUrl: string) => ["pricing", baseUrl] as const,
};

/** At most this many of a trace's replays are listed on its page. */
export const REPLAYS_PAGE_SIZE = 50;

/** The trace list, page by page through nextCursor. */
export function useTraceList(filter: TraceListFilter) {
  const client = useApiClient();
  return useInfiniteQuery({
    queryKey: queryKeys.traceList(client.baseUrl, filter),
    queryFn: ({ pageParam, signal }) =>
      client.listTraces(
        { limit: TRACE_PAGE_SIZE, cursor: pageParam, status: filter.status, q: filter.q },
        signal,
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    // While a new filter loads, keep showing (dimmed) the previous results
    // instead of flashing an empty page.
    placeholderData: keepPreviousData,
  });
}

/**
 * The first page, polled every few seconds while Live is on. TanStack
 * Query pauses the interval while the tab is hidden. The data stays
 * cached when Live is turned off, so arrived traces do not vanish.
 */
export function useTraceListHead(filter: TraceListFilter, live: boolean) {
  const client = useApiClient();
  return useQuery({
    queryKey: queryKeys.traceListHead(client.baseUrl, filter),
    queryFn: ({ signal }) =>
      client.listTraces({ limit: TRACE_PAGE_SIZE, status: filter.status, q: filter.q }, signal),
    enabled: live,
    refetchInterval: live ? LIVE_POLL_MS : false,
    refetchIntervalInBackground: false,
    staleTime: 0,
  });
}

/** The trace's tree without payloads: what the detail page draws. */
export function useTraceOutline(traceId: string, { enabled = true }: { enabled?: boolean } = {}) {
  const client = useApiClient();
  return useQuery({
    queryKey: queryKeys.traceOutline(client.baseUrl, traceId),
    queryFn: ({ signal }) => client.getTraceOutline(traceId, signal),
    enabled,
  });
}

/** The newest replays of a trace: the first page of ?replayOf=. */
export function useReplays(traceId: string) {
  const client = useApiClient();
  return useQuery({
    queryKey: queryKeys.replays(client.baseUrl, traceId),
    queryFn: ({ signal }) => client.listTraces({ limit: REPLAYS_PAGE_SIZE, replayOf: traceId }, signal),
  });
}

/** head compared with base, span by span. */
export function useDiff(base: string, head: string) {
  const client = useApiClient();
  return useQuery({
    queryKey: queryKeys.diff(client.baseUrl, base, head),
    queryFn: ({ signal }) => client.getDiff(base, head, signal),
  });
}

/**
 * One span with its payloads, fetched when it is selected. A stored span
 * never changes (the server keeps the first copy it received), so it never
 * goes stale.
 */
export function useSpanDetail(traceId: string, spanId: string | null) {
  const client = useApiClient();
  return useQuery({
    queryKey: queryKeys.span(client.baseUrl, traceId, spanId ?? ""),
    queryFn: ({ signal }) => client.getSpan(traceId, spanId ?? "", signal),
    enabled: spanId !== null,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/**
 * Which prices the server estimates costs from, for the tooltip of an
 * estimated cost. Fetched only where one is shown. A server from before
 * cost estimates answers 404: the tooltip then names no date.
 */
export function usePricing() {
  const client = useApiClient();
  return useQuery({
    queryKey: queryKeys.pricing(client.baseUrl),
    queryFn: ({ signal }) => client.getPricing(signal),
    staleTime: 5 * 60_000,
    retry: false,
  });
}
