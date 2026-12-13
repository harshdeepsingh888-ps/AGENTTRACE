import { useMemo, useState } from "react";

import {
  diffLines,
  foldUnchanged,
  sideBySide,
  splitLines,
  type LineRow,
  type SideBySideRow,
  type SideLine,
} from "../lib/line-diff";

/** Rows drawn at first; a button shows the rest. */
export const INITIAL_ROWS = 400;

interface SideBySideDiffProps {
  /** Accessible name of the table, e.g. "Input". */
  label: string;
  /** null: that side has nothing to show (not recorded, or no such span). */
  base: string | null;
  head: string | null;
}

const CELL_STYLES: Record<LineRow["type"], { base: string; head: string }> = {
  same: { base: "", head: "" },
  changed: {
    base: "bg-red-50 dark:bg-red-950/40",
    head: "bg-emerald-50 dark:bg-emerald-950/40",
  },
  removed: { base: "bg-red-50 dark:bg-red-950/40", head: "bg-gray-50 dark:bg-gray-900" },
  added: { base: "bg-gray-50 dark:bg-gray-900", head: "bg-emerald-50 dark:bg-emerald-950/40" },
};

/**
 * Two texts side by side, line by line, changes marked with − and + as
 * well as colour. Every line is a text node: payloads never become markup.
 */
export function SideBySideDiff({ label, base, head }: SideBySideDiffProps) {
  const { ops, aligned } = useMemo(() => diffLines(splitLines(base ?? ""), splitLines(head ?? "")), [base, head]);
  const full = useMemo(() => sideBySide(ops), [ops]);
  const folded = useMemo(() => foldUnchanged(full), [full]);
  const [unfolded, setUnfolded] = useState<ReadonlySet<number>>(() => new Set());
  const [showAll, setShowAll] = useState(false);

  const rows = useMemo(() => {
    const expanded: SideBySideRow[] = [];
    for (const row of folded) {
      if (row.type === "fold" && unfolded.has(row.from)) {
        expanded.push(...full.slice(row.from, row.from + row.count));
      } else {
        expanded.push(row);
      }
    }
    return expanded;
  }, [folded, full, unfolded]);
  const shown = showAll ? rows : rows.slice(0, INITIAL_ROWS);

  return (
    <div className="space-y-2">
      {!aligned && (
        <p className="text-xs text-gray-600 dark:text-gray-400">
          Too different to align line by line: shown as all of base replaced by all of head.
        </p>
      )}
      <div className="overflow-x-auto rounded border border-gray-200 dark:border-gray-800">
        <table aria-label={label} className="w-full table-fixed border-collapse font-mono text-xs">
          <colgroup>
            <col className="w-10" />
            <col className="w-4" />
            <col />
            <col className="w-10" />
            <col className="w-4" />
            <col />
          </colgroup>
          <thead className="bg-gray-50 text-left font-sans text-gray-500 dark:bg-gray-900 dark:text-gray-400">
            <tr>
              <th scope="colgroup" colSpan={3} className="px-2 py-1 font-medium">
                Base{base === null ? " (none)" : ""}
              </th>
              <th scope="colgroup" colSpan={3} className="border-l border-gray-200 px-2 py-1 font-medium dark:border-gray-800">
                Head{head === null ? " (none)" : ""}
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((row, index) =>
              row.type === "fold" ? (
                <tr key={`fold-${row.from}`}>
                  <td colSpan={6} className="bg-gray-50 px-2 py-0.5 text-center font-sans dark:bg-gray-900">
                    <button
                      type="button"
                      onClick={() => setUnfolded((current) => new Set(current).add(row.from))}
                      className="text-indigo-600 underline dark:text-indigo-400"
                    >
                      Show {row.count.toLocaleString("en-US")} unchanged lines
                    </button>
                  </td>
                </tr>
              ) : (
                <tr key={index} data-line={row.type}>
                  <Side
                    line={row.base}
                    marker={row.type === "changed" || row.type === "removed" ? "−" : ""}
                    className={CELL_STYLES[row.type].base}
                  />
                  <Side
                    line={row.head}
                    marker={row.type === "changed" || row.type === "added" ? "+" : ""}
                    className={CELL_STYLES[row.type].head}
                    divider
                  />
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>
      {!showAll && rows.length > INITIAL_ROWS && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="text-xs text-indigo-600 underline dark:text-indigo-400"
        >
          Show all {rows.length.toLocaleString("en-US")} lines
        </button>
      )}
    </div>
  );
}

interface SideProps {
  line: SideLine | null;
  marker: string;
  className: string;
  /** Draws the line between the two sides. */
  divider?: boolean;
}

function Side({ line, marker, className, divider = false }: SideProps) {
  const edge = divider ? "border-l border-gray-200 dark:border-gray-800" : "";
  return (
    <>
      <td className={`select-none px-1 text-right align-top text-gray-400 ${edge} ${className}`}>
        {line?.number ?? ""}
      </td>
      <td className={`select-none text-center align-top font-semibold ${className}`}>
        {marker === "" ? null : (
          <>
            <span aria-hidden="true">{marker}</span>
            <span className="sr-only">{marker === "+" ? "added" : "removed"}</span>
          </>
        )}
      </td>
      <td className={`whitespace-pre-wrap break-all pr-2 align-top ${className}`}>{line?.text ?? ""}</td>
    </>
  );
}
