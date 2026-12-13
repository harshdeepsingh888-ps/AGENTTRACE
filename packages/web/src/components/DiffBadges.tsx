import type { DiffState } from "../api/types";
import { STATE_LABELS } from "../lib/diff-tree";

/** Full class names, so Tailwind sees them. */
const STATE_STYLES: Record<DiffState, string> = {
  same: "bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300",
  changed: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
  added: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200",
  removed: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200",
  cached: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200",
  skipped: "bg-gray-100 italic text-gray-500 dark:bg-gray-900 dark:text-gray-400",
};

/** A diff row's state, in words: never colour alone. */
export function DiffStateBadge({ state, count }: { state: DiffState; count?: number }) {
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium ${STATE_STYLES[state]}`}>
      {count !== undefined && <span className="tabular-nums font-semibold">{count.toLocaleString("en-US")}</span>}
      {STATE_LABELS[state]}
    </span>
  );
}

/** Marks a trace recorded by at.replay. */
export function ReplayBadge({ title }: { title?: string }) {
  return (
    <span
      title={title}
      className="inline-flex shrink-0 items-center rounded bg-sky-100 px-1.5 py-0.5 text-xs font-semibold text-sky-800 dark:bg-sky-950 dark:text-sky-200"
    >
      Replay
    </span>
  );
}
