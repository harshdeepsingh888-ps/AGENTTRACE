import type { SpanStatus } from "../api/types";

export function StatusBadge({ status }: { status: SpanStatus }) {
  return status === "error" ? (
    <span className="inline-flex items-center gap-1 rounded-full bg-red-100 px-2 py-0.5 text-xs font-semibold text-red-800 dark:bg-red-950 dark:text-red-200">
      <span aria-hidden="true">✕</span>
      Error
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200">
      <span aria-hidden="true">✓</span>
      OK
    </span>
  );
}
