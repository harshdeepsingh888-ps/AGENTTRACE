import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { isApiError } from "../api/client";
import { useReplays, useTraceOutline } from "../api/queries";
import type { ReplayOf, SpanOutlineNode, TraceOutline } from "../api/types";
import { CopyButton } from "../components/CopyButton";
import { Cost, UnpricedCalls } from "../components/Cost";
import { ReplayBadge } from "../components/DiffBadges";
import { ErrorState } from "../components/ErrorState";
import { SpanPanel } from "../components/SpanPanel";
import { SpanTree, type ScrollTarget } from "../components/SpanTree";
import { StatusBadge } from "../components/StatusBadge";
import { formatDuration, formatTimestamp, formatTokenPair } from "../lib/format";
import { replayPlan } from "../lib/replay";
import { isUnpricedCall } from "../lib/costNotes";
import { ancestorIds, firstError, firstInTreeOrder, flattenTree, indexSpans } from "../lib/tree";
import { timeWindow } from "../lib/waterfall";

function Stat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-gray-500 dark:text-gray-400">{label}</dt>
      <dd className="tabular-nums">{children}</dd>
    </div>
  );
}

export function TraceDetailPage() {
  const { traceId = "" } = useParams();
  const outline = useTraceOutline(traceId);

  if (outline.isPending) {
    return (
      <p role="status" className="py-12 text-center text-sm text-gray-500">
        Loading trace…
      </p>
    );
  }
  if (outline.isError) {
    return (
      <div className="mx-auto max-w-xl space-y-4 py-8">
        <ErrorState
          title={isApiError(outline.error, "not_found") ? "Trace not found" : "Could not load this trace"}
          error={outline.error}
          what="This trace"
          onRetry={isApiError(outline.error, "not_found") ? undefined : () => void outline.refetch()}
        />
        <Link to="/" className="text-sm text-indigo-600 underline dark:text-indigo-400">
          Back to all traces
        </Link>
      </div>
    );
  }
  return (
    <TraceView
      key={traceId}
      outline={outline.data}
      refreshing={outline.isFetching}
      onRefresh={() => void outline.refetch()}
    />
  );
}

interface TraceViewProps {
  outline: TraceOutline;
  refreshing: boolean;
  onRefresh(): void;
}

/** `/diff?base=…&head=…`. */
export function diffPath(base: string, head: string): string {
  return `/diff?${new URLSearchParams({ base, head }).toString()}`;
}

function findSpan(roots: readonly SpanOutlineNode[], spanId: string): SpanOutlineNode | null {
  const stack = [...roots];
  for (let span = stack.pop(); span !== undefined; span = stack.pop()) {
    if (span.spanId === spanId) {
      return span;
    }
    stack.push(...span.children);
  }
  return null;
}

const linkClass = "text-indigo-600 underline dark:text-indigo-400";

/**
 * On a replay: where it came from, named from the source trace's outline
 * (cached, and without payloads), and a link to compare the two.
 */
function ReplayBanner({ traceId, replayOf }: { traceId: string; replayOf: ReplayOf }) {
  const source = useTraceOutline(replayOf.traceId);
  const missing = source.isError && isApiError(source.error, "not_found");
  const span = source.data === undefined ? null : findSpan([...source.data.spans, ...source.data.orphans], replayOf.spanId);
  const sourceName = source.data?.trace.name ?? null;

  return (
    <div
      role="note"
      aria-label="Replay"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-950 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-100"
    >
      <ReplayBadge />
      {missing ? (
        <p className="min-w-0 break-words">
          Replay of trace <code className="text-xs">{replayOf.traceId}</code> from span{" "}
          <code className="text-xs">{replayOf.spanId}</code>. This server does not have that trace: it may have been deleted.
        </p>
      ) : (
        <>
          <p className="min-w-0 break-words">
            Replay of{" "}
            <Link to={`/traces/${replayOf.traceId}`} className={linkClass}>
              {sourceName ?? <code className="text-xs">{replayOf.traceId}</code>}
            </Link>{" "}
            from{" "}
            <Link to={`/traces/${replayOf.traceId}?span=${replayOf.spanId}`} className={linkClass}>
              {span?.name ?? <code className="text-xs">{replayOf.spanId}</code>}
            </Link>
          </p>
          <Link
            to={diffPath(replayOf.traceId, traceId)}
            className="ml-auto rounded-md bg-sky-700 px-3 py-1 text-sm font-medium text-white hover:bg-sky-800"
          >
            Compare with source
          </Link>
        </>
      )}
    </div>
  );
}

/** On any trace: the replays recorded from it, newest first, each with a Compare link. */
function ReplayList({ traceId }: { traceId: string }) {
  const replays = useReplays(traceId);
  const [open, setOpen] = useState(false);
  const listId = useId();
  if (!replays.isSuccess || replays.data.traces.length === 0) {
    return null;
  }
  const { traces, nextCursor } = replays.data;
  const count = nextCursor === null ? String(traces.length) : `${traces.length}+`;

  return (
    <div className="text-sm">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((current) => !current)}
        className="rounded-md border border-gray-300 px-2.5 py-1 hover:bg-gray-100 dark:border-gray-700 dark:hover:bg-gray-800"
      >
        <span aria-hidden="true">{open ? "▾ " : "▸ "}</span>
        Replays ({count})
      </button>
      {open && (
        <ul
          id={listId}
          aria-label="Replays of this trace"
          className="mt-2 max-h-48 divide-y divide-gray-100 overflow-auto rounded-lg border border-gray-200 dark:divide-gray-800 dark:border-gray-800"
        >
          {traces.map((replay) => (
            <li key={replay.traceId} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5">
              <StatusBadge status={replay.status} />
              <Link to={`/traces/${replay.traceId}`} className={linkClass}>
                <time dateTime={replay.startTime}>{formatTimestamp(replay.startTime)}</time>
              </Link>
              <code className="text-xs text-gray-500">{replay.traceId}</code>
              <Link to={diffPath(traceId, replay.traceId)} className={`ml-auto ${linkClass}`}>
                Compare
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function TraceView({ outline, refreshing, onRefresh }: TraceViewProps) {
  const { trace, spans, orphans } = outline;
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedId = searchParams.get("span");

  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [activeId, setActiveId] = useState<string | null>(selectedId);
  const [scrollTarget, setScrollTarget] = useState<ScrollTarget | null>(() =>
    selectedId === null ? null : { spanId: selectedId, request: 0 },
  );
  const panelRef = useRef<HTMLDivElement>(null);

  const index = useMemo(() => indexSpans(spans, orphans), [spans, orphans]);
  const rows = useMemo(() => flattenTree(spans, orphans, collapsed), [spans, orphans, collapsed]);
  const timeline = useMemo(() => timeWindow(trace.startTime, trace.endTime), [trace.startTime, trace.endTime]);
  const failed = useMemo(() => firstError(index), [index]);
  const unpriced = useMemo(() => firstInTreeOrder(spans, orphans, isUnpricedCall), [spans, orphans]);
  const selected = selectedId === null ? null : (index.get(selectedId)?.span ?? null);
  const replay = useMemo(
    () => (selected === null ? undefined : replayPlan(spans, selected.spanId)),
    [spans, selected],
  );

  useEffect(() => {
    if (panelRef.current !== null) {
      panelRef.current.scrollTop = 0;
    }
  }, [selectedId]);

  function select(spanId: string) {
    setSearchParams(
      (params) => {
        const next = new URLSearchParams(params);
        next.set("span", spanId);
        return next;
      },
      { replace: true },
    );
  }

  /**
   * Selects a span anywhere in the tree: opens its ancestors, scrolls to it
   * and moves keyboard focus to the tree with the span as its active row.
   */
  function reveal(spanId: string) {
    const ancestors = ancestorIds(index, spanId);
    if (ancestors.some((id) => collapsed.has(id))) {
      setCollapsed((current) => {
        const next = new Set(current);
        for (const id of ancestors) {
          next.delete(id);
        }
        return next;
      });
    }
    select(spanId);
    setActiveId(spanId);
    setScrollTarget((current) => ({ spanId, request: (current?.request ?? 0) + 1, focus: true }));
  }

  function toggle(spanId: string, expanded: boolean) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (expanded) {
        next.delete(spanId);
      } else {
        next.add(spanId);
      }
      return next;
    });
    // Collapsing the branch the keyboard is in moves it to the branch's top.
    if (!expanded && activeId !== null && ancestorIds(index, activeId).includes(spanId)) {
      setActiveId(spanId);
    }
  }

  return (
    <div className="flex flex-col gap-3 lg:h-[calc(100dvh-5rem)]">
      <header className="space-y-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Link to="/" className="text-sm text-indigo-600 underline dark:text-indigo-400">
            ← Traces
          </Link>
          <h1 className="min-w-0 break-words text-lg font-semibold">
            {trace.name ?? <span className="italic text-gray-500">(unnamed trace)</span>}
          </h1>
          <StatusBadge status={trace.status} />
          <div className="ml-auto flex items-center gap-2">
            {failed !== null && (
              <button
                type="button"
                onClick={() => reveal(failed.spanId)}
                className="rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700"
              >
                Jump to first error
              </button>
            )}
            <button
              type="button"
              onClick={onRefresh}
              disabled={refreshing}
              className="rounded-md border border-gray-300 px-3 py-1.5 text-sm hover:bg-gray-100 disabled:opacity-60 dark:border-gray-700 dark:hover:bg-gray-800"
            >
              {refreshing ? "Refreshing…" : "Refresh"}
            </button>
          </div>
        </div>
        <dl aria-label="Trace summary" className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
          <Stat label="Started">
            <time dateTime={trace.startTime}>{formatTimestamp(trace.startTime)}</time>
          </Stat>
          <Stat label="Duration">{formatDuration(trace.durationMs)}</Stat>
          <Stat label="Spans">{trace.spanCount.toLocaleString("en-US")}</Stat>
          <Stat label="Errors">
            <span className={trace.errorCount > 0 ? "font-semibold text-red-700 dark:text-red-400" : ""}>
              {trace.errorCount.toLocaleString("en-US")}
            </span>
          </Stat>
          <Stat label="Tokens in / out">{formatTokenPair(trace.inputTokens, trace.outputTokens)}</Stat>
          <Stat label="Cost">
            <Cost usd={trace.costUsd} source={trace.costSource} />
            <UnpricedCalls trace={trace} onJump={unpriced === null ? undefined : () => reveal(unpriced.spanId)} />
          </Stat>
          <Stat label="Trace ID">
            <span className="flex items-center gap-2">
              <code className="text-xs">{trace.traceId}</code>
              <CopyButton text={trace.traceId} label="Copy trace ID" />
            </span>
          </Stat>
        </dl>
        {trace.replayOf !== null && <ReplayBanner traceId={trace.traceId} replayOf={trace.replayOf} />}
        <ReplayList traceId={trace.traceId} />
        {trace.status === "ok" && trace.errorCount > 0 && (
          <p className="text-xs text-gray-600 dark:text-gray-400">
            The run finished, but {trace.errorCount} {trace.errorCount === 1 ? "span" : "spans"} failed along the
            way.
          </p>
        )}
      </header>

      <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <section
          aria-label="Span tree and timeline"
          className="h-[60vh] min-h-0 overflow-hidden rounded-lg border border-gray-200 lg:h-auto dark:border-gray-800"
        >
          {rows.length === 0 ? (
            <p className="p-4 text-sm text-gray-500">This trace has no spans yet.</p>
          ) : (
            <SpanTree
              rows={rows}
              timeline={timeline}
              selectedId={selected?.spanId ?? null}
              activeId={activeId}
              scrollTarget={scrollTarget}
              onActiveChange={setActiveId}
              onSelect={select}
              onToggle={toggle}
            />
          )}
        </section>

        <section
          ref={panelRef}
          aria-label="Selected span"
          className="min-h-0 overflow-auto rounded-lg border border-gray-200 dark:border-gray-800"
        >
          {selected !== null ? (
            <SpanPanel key={selected.spanId} traceId={trace.traceId} span={selected} replay={replay} />
          ) : (
            <div className="p-4 text-sm text-gray-600 dark:text-gray-400">
              {selectedId !== null ? (
                <p role="alert">
                  This trace has no span <code>{selectedId}</code>. Pick one from the tree.
                </p>
              ) : (
                <p>
                  Select a span to see its input, output, error and attributes. Use the arrow keys in the tree, and
                  Enter to select.
                </p>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
