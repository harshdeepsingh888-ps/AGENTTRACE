import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useMemo, useRef, type KeyboardEvent } from "react";

import type { DiffRow, DiffState } from "../api/types";
import { rowName, STATE_LABELS, type VisibleDiffRow } from "../lib/diff-tree";
import { formatDelta, formatDuration } from "../lib/format";
import { DiffStateBadge } from "./DiffBadges";
import { KindIcon } from "./KindIcon";

export const DIFF_ROW_HEIGHT = 28;
const INDENT_PX = 14;

export function diffRowDomId(key: string): string {
  return `diff-row-${key}`;
}

export interface DiffScrollTarget {
  key: string;
  /** Changes on every request, so the same row can be scrolled to twice. */
  request: number;
  /** Also moves keyboard focus to the tree, with the row as its active row. */
  focus?: boolean;
}

interface DiffTreeProps {
  rows: VisibleDiffRow[];
  selectedKey: string | null;
  activeKey: string | null;
  firstDivergence: string | null;
  scrollTarget: DiffScrollTarget | null;
  onActiveChange(key: string): void;
  onSelect(key: string): void;
  onToggle(key: string, expanded: boolean): void;
}

/** "get_weather, tool, changed: status, error differ". */
export function diffRowLabel(row: DiffRow, firstDivergence: boolean): string {
  const span = row.head ?? row.base;
  const name =
    row.base !== null && row.head !== null && row.base.name !== row.head.name
      ? `${row.base.name} → ${row.head.name}`
      : rowName(row);
  const changes = row.changes.length > 0 ? `: ${row.changes.join(", ")} differ` : "";
  return `${name}, ${span?.kind ?? "span"}, ${STATE_LABELS[row.state]}${changes}${
    firstDivergence ? ", first divergence" : ""
  }`;
}

const ROW_BACKGROUNDS: Record<DiffState, string> = {
  same: "hover:bg-gray-50 dark:hover:bg-gray-900",
  changed: "bg-amber-50 hover:bg-amber-100 dark:bg-amber-950/30 dark:hover:bg-amber-950/60",
  added: "bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-950/30 dark:hover:bg-emerald-950/60",
  removed: "bg-red-50 hover:bg-red-100 dark:bg-red-950/30 dark:hover:bg-red-950/60",
  cached: "hover:bg-gray-50 dark:hover:bg-gray-900",
  skipped: "text-gray-500 hover:bg-gray-50 dark:text-gray-400 dark:hover:bg-gray-900",
};

/**
 * Two traces' spans aligned in one tree, a row per pair. Virtualized like
 * SpanTree, with its keyboard model: focus stays on the tree and moves
 * through aria-activedescendant; arrows move, Right/Left open and close,
 * Enter or Space selects.
 */
export function DiffTree({
  rows,
  selectedKey,
  activeKey,
  firstDivergence,
  scrollTarget,
  onActiveChange,
  onSelect,
  onToggle,
}: DiffTreeProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => DIFF_ROW_HEIGHT,
    overscan: 12,
  });

  const indexByKey = useMemo(() => new Map(rows.map((visible, index) => [visible.row.key, index])), [rows]);

  useEffect(() => {
    if (scrollTarget === null) {
      return;
    }
    const index = indexByKey.get(scrollTarget.key);
    if (index !== undefined) {
      virtualizer.scrollToIndex(index, { align: "auto" });
    }
    if (scrollTarget.focus === true) {
      scrollRef.current?.focus({ preventScroll: true });
    }
    // Only a new request scrolls; row changes alone must not.
  }, [scrollTarget]);

  const activeIndex = activeKey === null ? -1 : (indexByKey.get(activeKey) ?? -1);

  function moveTo(index: number) {
    const visible = rows[index];
    if (visible !== undefined) {
      onActiveChange(visible.row.key);
      virtualizer.scrollToIndex(index, { align: "auto" });
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const current = activeIndex === -1 ? 0 : activeIndex;
    const visible = rows[current];
    let handled = true;

    switch (event.key) {
      case "ArrowDown":
        moveTo(activeIndex === -1 ? 0 : Math.min(current + 1, rows.length - 1));
        break;
      case "ArrowUp":
        moveTo(activeIndex === -1 ? 0 : Math.max(current - 1, 0));
        break;
      case "Home":
        moveTo(0);
        break;
      case "End":
        moveTo(rows.length - 1);
        break;
      case "ArrowRight":
        if (visible?.hasChildren && !visible.expanded) {
          onToggle(visible.row.key, true);
        } else if (visible?.expanded) {
          moveTo(current + 1);
        }
        break;
      case "ArrowLeft":
        if (visible?.expanded) {
          onToggle(visible.row.key, false);
        } else if (visible?.parentKey) {
          const parentIndex = indexByKey.get(visible.parentKey);
          if (parentIndex !== undefined) {
            moveTo(parentIndex);
          }
        }
        break;
      case "Enter":
      case " ":
        if (visible !== undefined) {
          onSelect(visible.row.key);
        }
        break;
      default:
        handled = false;
    }
    if (handled) {
      event.preventDefault();
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        className="flex border-b border-gray-200 text-xs text-gray-500 dark:border-gray-800 dark:text-gray-400"
        aria-hidden="true"
      >
        <div className="min-w-0 flex-1 px-2 py-1">Span</div>
        <div className="w-20 shrink-0 px-2 py-1 text-right">Base</div>
        <div className="w-20 shrink-0 px-2 py-1 text-right">Head</div>
        <div className="w-24 shrink-0 px-2 py-1 text-right">Change</div>
      </div>

      <div
        ref={scrollRef}
        role="tree"
        aria-label="Aligned spans"
        tabIndex={0}
        aria-activedescendant={activeKey !== null && activeIndex !== -1 ? diffRowDomId(activeKey) : undefined}
        onKeyDown={onKeyDown}
        className="relative min-h-0 flex-1 overflow-auto"
      >
        <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
          {virtualizer.getVirtualItems().map((item) => {
            const visible = rows[item.index];
            if (visible === undefined) {
              return null;
            }
            const key = visible.row.key;
            return (
              <DiffTreeRow
                key={key}
                visible={visible}
                style={{ height: item.size, transform: `translateY(${item.start}px)` }}
                selected={key === selectedKey}
                active={key === activeKey}
                firstDivergence={key === firstDivergence}
                onClick={() => {
                  onActiveChange(key);
                  onSelect(key);
                }}
                onToggle={() => onToggle(key, !visible.expanded)}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}

interface DiffTreeRowProps {
  visible: VisibleDiffRow;
  style: { height: number; transform: string };
  selected: boolean;
  active: boolean;
  firstDivergence: boolean;
  onClick(): void;
  onToggle(): void;
}

function DiffTreeRow({ visible, style, selected, active, firstDivergence, onClick, onToggle }: DiffTreeRowProps) {
  const { row, depth } = visible;
  const span = row.head ?? row.base;
  const name = rowName(row);
  const background = selected ? "bg-indigo-100 dark:bg-indigo-950" : ROW_BACKGROUNDS[row.state];

  return (
    <div
      id={diffRowDomId(row.key)}
      role="treeitem"
      aria-level={depth + 1}
      aria-expanded={visible.hasChildren ? visible.expanded : undefined}
      aria-selected={selected}
      aria-setsize={visible.siblings}
      aria-posinset={visible.position}
      aria-label={diffRowLabel(row, firstDivergence)}
      data-row-key={row.key}
      data-state={row.state}
      onClick={onClick}
      style={style}
      className={`absolute left-0 right-0 top-0 flex cursor-pointer items-center text-sm ${background} ${
        active ? "outline-2 -outline-offset-2 outline-indigo-500" : ""
      }`}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5 pr-2" style={{ paddingLeft: 4 + depth * INDENT_PX }}>
        {visible.hasChildren ? (
          <button
            type="button"
            tabIndex={-1}
            aria-label={visible.expanded ? `Collapse ${name}` : `Expand ${name}`}
            onClick={(event) => {
              event.stopPropagation();
              onToggle();
            }}
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-xs text-gray-500 hover:bg-gray-200 dark:hover:bg-gray-700"
          >
            {visible.expanded ? "▾" : "▸"}
          </button>
        ) : (
          <span className="w-4 shrink-0" />
        )}
        <span aria-hidden="true" className="contents">
          <DiffStateBadge state={row.state} />
          {span !== null && <KindIcon kind={span.kind} />}
        </span>
        <span className={`truncate ${row.state === "removed" ? "line-through decoration-red-400" : ""}`} title={name}>
          {row.base !== null && row.head !== null && row.base.name !== row.head.name ? (
            <>
              {row.base.name} → {row.head.name}
            </>
          ) : (
            name
          )}
        </span>
        {firstDivergence && (
          <span aria-hidden="true" className="shrink-0 rounded bg-indigo-600 px-1.5 text-xs font-semibold text-white">
            first divergence
          </span>
        )}
      </div>
      <div aria-hidden="true" className="w-20 shrink-0 px-2 text-right text-xs tabular-nums text-gray-600 dark:text-gray-400">
        {row.base === null ? "" : formatDuration(row.base.durationMs)}
      </div>
      <div aria-hidden="true" className="w-20 shrink-0 px-2 text-right text-xs tabular-nums text-gray-600 dark:text-gray-400">
        {row.head === null ? "" : formatDuration(row.head.durationMs)}
      </div>
      <div aria-hidden="true" className="w-24 shrink-0 px-2 text-right text-xs tabular-nums text-gray-600 dark:text-gray-400">
        {row.base !== null && row.head !== null ? formatDelta(row.deltas.durationMs, formatDuration) : ""}
      </div>
    </div>
  );
}
