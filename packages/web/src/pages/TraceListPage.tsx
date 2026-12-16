import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";

import { TRACE_PAGE_SIZE, useTraceList, useTraceListHead, type TraceListFilter } from "../api/queries";
import type { SpanStatus, TraceSummary } from "../api/types";
import { Cost, UnpricedCalls } from "../components/Cost";
import { ReplayBadge } from "../components/DiffBadges";
import { describeError, ErrorState } from "../components/ErrorState";
import { GettingStarted } from "../components/GettingStarted";
import { StatusBadge } from "../components/StatusBadge";
import { useConnection } from "../connection/ConnectionProvider";
import {
  formatDuration,
  formatRelativeTime,
  formatTimestamp,
  formatTokenPair,
} from "../lib/format";
import { mergeTraces } from "../lib/traces";
import { useKeepScrollPosition } from "../lib/use-keep-scroll-position";
import { useNow } from "../lib/use-now";

const SEARCH_DEBOUNCE_MS = 300;

function parseStatus(value: string | null): SpanStatus | null {
  return value === "ok" || value === "error" ? value : null;
}

/**
 * The search box's text, written to `?q=` once typing pauses. URL changes
 * from elsewhere (back button, a shared link) replace the text, but not the
 * URL updates this hook made itself, which could undo newer keystrokes.
 */
function useDebouncedSearch(
  q: string,
  commit: (value: string) => void,
): [string, (value: string) => void] {
  const [text, setText] = useState(q);
  const committed = useRef(q);
  const commitRef = useRef(commit);
  useLayoutEffect(() => {
    commitRef.current = commit;
  });

  useEffect(() => {
    if (q !== committed.current) {
      committed.current = q;
      setText(q);
    }
  }, [q]);

  useEffect(() => {
    if (text === committed.current) {
      return;
    }
    const timer = setTimeout(() => {
      committed.current = text.trim() === "" ? "" : text;
      commitRef.current(text);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text]);

  return [text, setText];
}

const STATUS_OPTIONS: Array<{ value: SpanStatus | null; label: string; hint: string }> = [
  { value: null, label: "All", hint: "Every trace" },
  {
    value: "error",
    label: "Failed",
    hint: "Traces whose root span failed. A run that recovered from a failed step is OK, and its error count shows the failure.",
  },
  { value: "ok", label: "OK", hint: "Traces whose root span succeeded" },
];

export function TraceListPage() {
  const { connection } = useConnection();
  const [searchParams, setSearchParams] = useSearchParams();
  const status = parseStatus(searchParams.get("status"));
  const q = searchParams.get("q") ?? "";
  const filter = useMemo<TraceListFilter>(() => ({ status, q: q.trim() }), [status, q]);
  const filtered = filter.status !== null || filter.q !== "";
  const [live, setLive] = useState(false);
  const searchId = useId();

  // The parameters as last written, which can be newer than the last render.
  // setSearchParams hands an updater function the rendered ones, so a status
  // clicked just after the search was written would drop the search.
  const latestParams = useRef(searchParams);
  useLayoutEffect(() => {
    latestParams.current = searchParams;
  }, [searchParams]);

  function updateParams(change: (params: URLSearchParams) => void) {
    const next = new URLSearchParams(latestParams.current);
    change(next);
    latestParams.current = next;
    setSearchParams(next, { replace: true });
  }

  const [searchText, setSearchText] = useDebouncedSearch(q, (value) =>
    updateParams((params) => {
      if (value.trim() === "") {
        params.delete("q");
      } else {
        params.set("q", value);
      }
    }),
  );

  const list = useTraceList(filter);
  const head = useTraceListHead(filter, live);
  const loaded = useMemo(() => list.data?.pages.flatMap((page) => page.traces) ?? [], [list.data]);
  const traces = useMemo(
    () => (head.data === undefined ? loaded : mergeTraces(head.data.traces, loaded)),
    [head.data, loaded],
  );
  useKeepScrollPosition(traces);

  return (
    <div>
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="mr-auto text-xl font-semibold">Traces</h1>

        <div role="group" aria-label="Filter by status" className="flex rounded-md border border-gray-300 dark:border-gray-700">
          {STATUS_OPTIONS.map((option) => (
            <button
              key={option.label}
              type="button"
              aria-pressed={status === option.value}
              title={option.hint}
              onClick={() =>
                updateParams((params) => {
                  if (option.value === null) {
                    params.delete("status");
                  } else {
                    params.set("status", option.value);
                  }
                })
              }
              className="px-3 py-1 text-sm first:rounded-l-md last:rounded-r-md aria-pressed:bg-gray-900 aria-pressed:text-white dark:aria-pressed:bg-gray-100 dark:aria-pressed:text-gray-900"
            >
              {option.label}
            </button>
          ))}
        </div>

        <label htmlFor={searchId} className="sr-only">
          Search trace names
        </label>
        <input
          id={searchId}
          type="search"
          value={searchText}
          onChange={(event) => setSearchText(event.target.value)}
          placeholder="Search names…"
          maxLength={200}
          spellCheck={false}
          className="w-56 rounded-md border border-gray-300 bg-white px-3 py-1 text-sm dark:border-gray-700 dark:bg-gray-900"
        />

        <button
          type="button"
          aria-pressed={live}
          onClick={() => setLive((value) => !value)}
          title="Check for new traces every 3 seconds while this tab is visible"
          className="flex items-center gap-2 rounded-md border border-gray-300 px-3 py-1 text-sm dark:border-gray-700 aria-pressed:border-emerald-600 aria-pressed:text-emerald-700 dark:aria-pressed:border-emerald-500 dark:aria-pressed:text-emerald-400"
        >
          <span
            aria-hidden="true"
            className={`h-2 w-2 rounded-full ${live ? "animate-pulse bg-emerald-500" : "bg-gray-400"}`}
          />
          Live
        </button>
      </div>

      {live && head.isError && (
        <p role="status" className="mt-2 text-sm text-amber-700 dark:text-amber-400">
          Live updates are failing: {describeError(head.error, "The trace list")} Retrying every few
          seconds.
        </p>
      )}

      <div className="mt-4">
        {list.isPending ? (
          <p role="status" className="py-12 text-center text-sm text-gray-500">
            Loading traces…
          </p>
        ) : list.isError && traces.length === 0 ? (
          <ErrorState
            title="Could not load traces"
            error={list.error}
            what="The trace list"
            onRetry={() => void list.refetch()}
          />
        ) : traces.length === 0 ? (
          filtered ? (
            <div className="py-12 text-center text-sm">
              <p>No traces match these filters.</p>
              <button
                type="button"
                onClick={() => {
                  setSearchText("");
                  updateParams((params) => {
                    params.delete("status");
                    params.delete("q");
                  });
                }}
                className="mt-2 text-indigo-600 underline dark:text-indigo-400"
              >
                Clear filters
              </button>
            </div>
          ) : (
            <GettingStarted baseUrl={connection?.baseUrl ?? window.location.origin} />
          )
        ) : (
          <>
            <TraceTable traces={traces} dimmed={list.isPlaceholderData} />
            <div className="mt-4 flex flex-col items-center gap-2 text-sm">
              {list.isFetchNextPageError && (
                <ErrorState title="Could not load more traces" error={list.error} what="The trace list" />
              )}
              {list.hasNextPage ? (
                <button
                  type="button"
                  onClick={() => void list.fetchNextPage()}
                  disabled={list.isFetchingNextPage}
                  className="rounded-md border border-gray-300 px-4 py-1.5 hover:bg-gray-100 disabled:opacity-60 dark:border-gray-700 dark:hover:bg-gray-800"
                >
                  {list.isFetchingNextPage ? "Loading…" : `Load ${TRACE_PAGE_SIZE} more`}
                </button>
              ) : (
                <p className="text-gray-500">
                  {traces.length === 1 ? "1 trace" : `${traces.length} traces`}, all shown
                </p>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function TraceTable({ traces, dimmed }: { traces: TraceSummary[]; dimmed: boolean }) {
  const now = useNow();
  const navigate = useNavigate();
  const cell = "px-3 py-2 whitespace-nowrap";

  return (
    <div className={`overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-800 ${dimmed ? "opacity-60" : ""}`}>
      <table className="w-full text-left text-sm">
        <caption className="sr-only">Traces, newest first</caption>
        <thead className="bg-gray-50 text-xs uppercase tracking-wide text-gray-500 dark:bg-gray-900 dark:text-gray-400">
          <tr>
            <th scope="col" className={cell}>Status</th>
            <th scope="col" className={`${cell} w-full`}>Name</th>
            <th scope="col" className={cell}>Started</th>
            <th scope="col" className={`${cell} text-right`}>Duration</th>
            <th scope="col" className={`${cell} text-right`}>Spans</th>
            <th scope="col" className={`${cell} text-right`}>Errors</th>
            <th scope="col" className={`${cell} text-right`}>Tokens in / out</th>
            <th scope="col" className={`${cell} text-right`}>Cost</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
          {traces.map((trace) => {
            const href = `/traces/${encodeURIComponent(trace.traceId)}`;
            return (
              <tr
                key={trace.traceId}
                data-row-id={trace.traceId}
                onClick={(event) => {
                  if (!(event.target as HTMLElement).closest("a, button")) {
                    navigate(href);
                  }
                }}
                className="cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-900"
              >
                <td className={cell}>
                  <StatusBadge status={trace.status} />
                </td>
                <td className={`${cell} max-w-0 truncate`}>
                  {trace.replayOf !== null && (
                    <span className="mr-2 align-middle">
                      <ReplayBadge title={`Replay of trace ${trace.replayOf.traceId}`} />
                    </span>
                  )}
                  <Link to={href} className="font-medium hover:underline">
                    {trace.name ?? (
                      <span className="italic text-gray-500">unnamed (root span not received yet)</span>
                    )}
                  </Link>
                </td>
                <td className={cell}>
                  <time dateTime={trace.startTime} title={formatTimestamp(trace.startTime)}>
                    {formatRelativeTime(trace.startTime, now)}
                  </time>
                </td>
                <td className={`${cell} text-right tabular-nums`}>{formatDuration(trace.durationMs)}</td>
                <td className={`${cell} text-right tabular-nums`}>{trace.spanCount}</td>
                <td className={`${cell} text-right tabular-nums`}>
                  {trace.errorCount > 0 ? (
                    <span
                      title={
                        trace.status === "ok"
                          ? `The run finished, but ${trace.errorCount} span(s) failed along the way`
                          : `${trace.errorCount} span(s) failed`
                      }
                      className="rounded-full bg-red-100 px-2 py-0.5 font-semibold text-red-800 dark:bg-red-950 dark:text-red-200"
                    >
                      {trace.errorCount}
                    </span>
                  ) : (
                    <span className="text-gray-400">0</span>
                  )}
                </td>
                <td className={`${cell} text-right tabular-nums`}>
                  {formatTokenPair(trace.inputTokens, trace.outputTokens)}
                </td>
                <td className={`${cell} text-right tabular-nums`}>
                  <Cost usd={trace.costUsd} source={trace.costSource} />
                  <UnpricedCalls trace={trace} compact />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
