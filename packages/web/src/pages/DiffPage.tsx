import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";

import { isApiError } from "../api/client";
import { useDiff } from "../api/queries";
import type { DiffNumbers, DiffState, TraceDiff, TraceSummary } from "../api/types";
import { Cost, CostDelta, UnpricedCalls } from "../components/Cost";
import { DiffStateBadge } from "../components/DiffBadges";
import { DiffRowPanel } from "../components/DiffRowPanel";
import { DiffTree, type DiffScrollTarget } from "../components/DiffTree";
import { ErrorState } from "../components/ErrorState";
import { StatusBadge } from "../components/StatusBadge";
import { unpricedCaution } from "../lib/costNotes";
import { ancestorKeys, indexDiffRows, visibleDiffRows } from "../lib/diff-tree";
import { formatDelta, formatDuration, formatTimestamp, formatTokens } from "../lib/format";

const TRACE_ID = /^[0-9a-f]{32}$/;
const STATE_ORDER: DiffState[] = ["changed", "added", "removed", "cached", "skipped", "same"];
const linkClass = "text-indigo-600 underline dark:text-indigo-400";

/** /diff?base=&head=: two traces compared span by span. */
export function DiffPage() {
  const [searchParams] = useSearchParams();
  const base = searchParams.get("base") ?? "";
  const head = searchParams.get("head") ?? "";

  if (!TRACE_ID.test(base) || !TRACE_ID.test(head)) {
    return (
      <div className="mx-auto max-w-xl space-y-4 py-8">
        <h1 className="text-lg font-semibold">Compare two traces</h1>
        <p role="alert" className="text-sm text-gray-700 dark:text-gray-300">
          This page needs two trace IDs, as <code>/diff?base=…&amp;head=…</code>: each 32 lowercase hex characters.
          Open it from a replay&apos;s &quot;Compare with source&quot; link, or from the replays listed on a trace.
        </p>
        <Link to="/" className={`text-sm ${linkClass}`}>
          Back to all traces
        </Link>
      </div>
    );
  }
  return <DiffLoader key={`${base}:${head}`} base={base} head={head} />;
}

function DiffLoader({ base, head }: { base: string; head: string }) {
  const diff = useDiff(base, head);
  if (diff.isPending) {
    return (
      <p role="status" className="py-12 text-center text-sm text-gray-500">
        Comparing traces…
      </p>
    );
  }
  if (diff.isError) {
    const notFound = isApiError(diff.error, "not_found");
    return (
      <div className="mx-auto max-w-xl space-y-4 py-8">
        <ErrorState
          title={notFound ? "Trace not found" : "Could not compare these traces"}
          error={diff.error}
          what="One of these traces"
          onRetry={notFound ? undefined : () => void diff.refetch()}
        />
        <Link to="/" className={`text-sm ${linkClass}`}>
          Back to all traces
        </Link>
      </div>
    );
  }
  return <DiffView diff={diff.data} />;
}

function TraceCard({ label, trace }: { label: string; trace: TraceSummary }) {
  return (
    <div className="min-w-0 rounded-lg border border-gray-200 px-3 py-2 dark:border-gray-800">
      <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">{label}</p>
      <p className="flex min-w-0 items-center gap-2">
        <Link to={`/traces/${trace.traceId}`} className={`truncate font-medium ${linkClass}`}>
          {trace.name ?? "(unnamed trace)"}
        </Link>
        <StatusBadge status={trace.status} />
      </p>
      <p className="text-xs text-gray-500 dark:text-gray-400">
        <time dateTime={trace.startTime}>{formatTimestamp(trace.startTime)}</time> ·{" "}
        <code>{trace.traceId}</code>
      </p>
    </div>
  );
}

type Amount = "durationMs" | "inputTokens" | "outputTokens";

const TOTALS: Array<{ label: string; key: Amount; format: (value: number) => string }> = [
  { label: "Duration", key: "durationMs", format: formatDuration },
  { label: "Tokens in", key: "inputTokens", format: formatTokens },
  { label: "Tokens out", key: "outputTokens", format: formatTokens },
];

function amount(numbers: DiffNumbers, key: Amount, format: (value: number) => string): string {
  const value = numbers[key];
  return value === null ? "—" : format(value);
}

function Totals({ diff }: { diff: TraceDiff }) {
  const { totals } = diff.summary;
  return (
    <table aria-label="Totals" className="text-sm">
      <thead className="text-xs text-gray-500 dark:text-gray-400">
        <tr>
          <td />
          <th scope="col" className="px-3 text-right font-medium">
            Base
          </th>
          <th scope="col" className="px-3 text-right font-medium">
            Head
          </th>
          <th scope="col" className="px-3 text-right font-medium">
            Change
          </th>
        </tr>
      </thead>
      <tbody className="tabular-nums">
        {TOTALS.map(({ label, key, format }) => (
          <tr key={key}>
            <th scope="row" className="pr-3 text-left font-normal text-gray-500 dark:text-gray-400">
              {label}
            </th>
            <td className="px-3 text-right">{amount(totals.base, key, format)}</td>
            <td className="px-3 text-right">{amount(totals.head, key, format)}</td>
            <td className="px-3 text-right">{formatDelta(totals.delta[key], format)}</td>
          </tr>
        ))}
        <tr>
          <th scope="row" className="pr-3 text-left font-normal text-gray-500 dark:text-gray-400">
            Cost
          </th>
          <td className="px-3 text-right">
            <Cost usd={totals.base.costUsd} source={totals.base.costSource} />
            <UnpricedCalls trace={diff.base} compact />
          </td>
          <td className="px-3 text-right">
            <Cost usd={totals.head.costUsd} source={totals.head.costSource} />
            <UnpricedCalls trace={diff.head} compact />
          </td>
          <td className="px-3 text-right">
            <CostDelta delta={totals.delta.costUsd} source={totals.delta.costSource} />
          </td>
        </tr>
      </tbody>
    </table>
  );
}

function Saved({ diff }: { diff: TraceDiff }) {
  const { saved, counts } = diff.summary;
  if (saved === null) {
    return null;
  }
  const served = counts.cached;
  // What the recording spent on those steps; unknown amounts (no price for
  // the model, say) are left out rather than shown as zero.
  const tokens =
    saved.inputTokens === null && saved.outputTokens === null
      ? null
      : (saved.inputTokens ?? 0) + (saved.outputTokens ?? 0);
  const parts: Array<{ key: string; node: ReactNode }> = [];
  if (tokens !== null) {
    parts.push({ key: "tokens", node: `${formatTokens(tokens)} tokens` });
  }
  if (saved.costUsd !== null) {
    parts.push({ key: "cost", node: <Cost usd={saved.costUsd} source={saved.costSource} /> });
  }
  if (saved.durationMs !== null) {
    parts.push({ key: "duration", node: formatDuration(saved.durationMs) });
  }
  const caution = unpricedCaution(diff.base, diff.head);
  return (
    <p className="text-sm text-sky-900 dark:text-sky-200" data-testid="diff-saved">
      Served {served.toLocaleString("en-US")} {served === 1 ? "step" : "steps"} from the recording
      {parts.length > 0 && ", saving "}
      {parts.map((part, index) => (
        <Fragment key={part.key}>
          {index === 0 ? "" : index === parts.length - 1 ? " and " : ", "}
          {part.node}
        </Fragment>
      ))}
      .
      {caution !== null && (
        <span className="text-gray-600 dark:text-gray-400" data-testid="diff-unpriced">{` ${caution}`}</span>
      )}
    </p>
  );
}

function Relation({ diff, children }: { diff: TraceDiff; children?: ReactNode }) {
  if (diff.relation === "replay") {
    const fromSpan = diff.head.replayOf?.spanId;
    const point = diff.rows.find((row) => row.base?.spanId === fromSpan)?.base?.name;
    return (
      <p className="text-sm text-gray-700 dark:text-gray-300">
        Head is a replay of base{point === undefined ? "" : <> from <strong>{point}</strong></>}: spans are matched
        to the recorded spans they replayed. {children}
      </p>
    );
  }
  return (
    <p className="text-sm text-gray-700 dark:text-gray-300">
      Unrelated traces: spans are matched by their place in the tree (kind, name and order among siblings). {children}
    </p>
  );
}

function DiffView({ diff }: { diff: TraceDiff }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedKey = searchParams.get("row");
  const { firstDivergence, counts } = diff.summary;

  const index = useMemo(() => indexDiffRows(diff.rows), [diff.rows]);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [activeKey, setActiveKey] = useState<string | null>(selectedKey);
  const [scrollTarget, setScrollTarget] = useState<DiffScrollTarget | null>(() =>
    selectedKey === null ? null : { key: selectedKey, request: 0 },
  );
  const visible = useMemo(() => visibleDiffRows(index, collapsed), [index, collapsed]);
  const selectedIndex = selectedKey === null ? undefined : index.indexByKey.get(selectedKey);
  const selected = selectedIndex === undefined ? null : (diff.rows[selectedIndex] ?? null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (panelRef.current !== null) {
      panelRef.current.scrollTop = 0;
    }
  }, [selectedKey]);

  function select(key: string) {
    setSearchParams(
      (params) => {
        const next = new URLSearchParams(params);
        next.set("row", key);
        return next;
      },
      { replace: true },
    );
  }

  /** Selects a row anywhere: opens its ancestors, scrolls to it and focuses the tree on it. */
  function reveal(key: string) {
    const ancestors = ancestorKeys(index, key);
    if (ancestors.some((ancestor) => collapsed.has(ancestor))) {
      setCollapsed((current) => {
        const next = new Set(current);
        for (const ancestor of ancestors) {
          next.delete(ancestor);
        }
        return next;
      });
    }
    select(key);
    setActiveKey(key);
    setScrollTarget((current) => ({ key, request: (current?.request ?? 0) + 1, focus: true }));
  }

  function toggle(key: string, expanded: boolean) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (expanded) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
    if (!expanded && activeKey !== null && ancestorKeys(index, activeKey).includes(key)) {
      setActiveKey(key);
    }
  }

  return (
    <div className="flex flex-col gap-3 lg:h-[calc(100dvh-5rem)]">
      <header className="space-y-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Link to="/" className={`text-sm ${linkClass}`}>
            ← Traces
          </Link>
          <h1 className="text-lg font-semibold">Compare traces</h1>
          <div className="ml-auto">
            {firstDivergence !== null ? (
              <button
                type="button"
                onClick={() => reveal(firstDivergence)}
                className="rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-700"
              >
                Jump to first divergence
              </button>
            ) : (
              <p className="text-sm text-gray-600 dark:text-gray-400">No divergence: the runs match span for span.</p>
            )}
          </div>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          <TraceCard label="Base" trace={diff.base} />
          <TraceCard label="Head" trace={diff.head} />
        </div>
        <Relation diff={diff} />
        <div className="flex flex-wrap items-start gap-x-8 gap-y-3">
          <ul aria-label="Span counts" className="flex flex-wrap gap-1.5">
            {STATE_ORDER.filter((state) => counts[state] > 0 || state === "same").map((state) => (
              <li key={state}>
                <DiffStateBadge state={state} count={counts[state]} />
              </li>
            ))}
          </ul>
          <Totals diff={diff} />
        </div>
        <Saved diff={diff} />
      </header>

      <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <section
          aria-label="Aligned span tree"
          className="h-[60vh] min-h-0 overflow-hidden rounded-lg border border-gray-200 lg:h-auto dark:border-gray-800"
        >
          {visible.length === 0 ? (
            <p className="p-4 text-sm text-gray-500">Neither trace has spans yet.</p>
          ) : (
            <DiffTree
              rows={visible}
              selectedKey={selected?.key ?? null}
              activeKey={activeKey}
              firstDivergence={firstDivergence}
              scrollTarget={scrollTarget}
              onActiveChange={setActiveKey}
              onSelect={select}
              onToggle={toggle}
            />
          )}
        </section>

        <section
          ref={panelRef}
          aria-label="Selected span pair"
          className="min-h-0 overflow-auto rounded-lg border border-gray-200 dark:border-gray-800"
        >
          {selected !== null ? (
            <DiffRowPanel
              key={selected.key}
              row={selected}
              baseTraceId={diff.base.traceId}
              headTraceId={diff.head.traceId}
            />
          ) : (
            <div className="p-4 text-sm text-gray-600 dark:text-gray-400">
              {selectedKey !== null ? (
                <p role="alert">
                  This comparison has no row <code>{selectedKey}</code>. Pick one from the tree.
                </p>
              ) : (
                <p>
                  Select a span to compare its status, error, usage, input and output across both runs. Use the arrow
                  keys in the tree, and Enter to select.
                </p>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
