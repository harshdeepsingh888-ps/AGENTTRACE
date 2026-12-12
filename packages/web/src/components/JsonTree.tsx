import { useState } from "react";

import type { JsonValue } from "../api/types";
import { LongText } from "./LongText";

/** Children shown before a "Show more" button, per object or array. */
const CHILD_LIMIT = 200;

interface JsonTreeProps {
  value: JsonValue;
  /** Levels open at first; deeper objects and arrays start collapsed. */
  expandDepth?: number;
}

/**
 * A collapsible view of a JSON value. Keys and values are React text
 * nodes, so markup inside agent payloads shows as characters and is never
 * parsed as HTML.
 */
export function JsonTree({ value, expandDepth = 2 }: JsonTreeProps) {
  return (
    <div className="overflow-x-auto font-mono text-xs leading-5">
      <JsonNode value={value} depth={0} expandDepth={expandDepth} label={null} />
    </div>
  );
}

function Scalar({ value }: { value: Exclude<JsonValue, object> | null }) {
  if (value === null) {
    return <span className="text-purple-700 dark:text-purple-300">null</span>;
  }
  if (typeof value === "string") {
    return (
      <span className="whitespace-pre-wrap break-all text-emerald-800 dark:text-emerald-300">
        &quot;
        <LongText text={value} />
        &quot;
      </span>
    );
  }
  if (typeof value === "number") {
    return <span className="text-sky-700 dark:text-sky-300">{String(value)}</span>;
  }
  return <span className="text-purple-700 dark:text-purple-300">{String(value)}</span>;
}

function Label({ label }: { label: string | null }) {
  return label === null ? null : (
    <span className="text-gray-600 dark:text-gray-400">
      {label}
      {": "}
    </span>
  );
}

function JsonNode({
  value,
  depth,
  expandDepth,
  label,
}: {
  value: JsonValue;
  depth: number;
  expandDepth: number;
  label: string | null;
}) {
  const [open, setOpen] = useState(depth < expandDepth);
  const [limit, setLimit] = useState(CHILD_LIMIT);

  if (value === null || typeof value !== "object") {
    return (
      <div className="break-words">
        <Label label={label} />
        <Scalar value={value} />
      </div>
    );
  }

  const isArray = Array.isArray(value);
  const entries: Array<[string, JsonValue]> = isArray
    ? value.map((item, index) => [String(index), item])
    : Object.entries(value);
  const summary = isArray
    ? `[${entries.length} ${entries.length === 1 ? "item" : "items"}]`
    : `{${entries.length} ${entries.length === 1 ? "key" : "keys"}}`;

  if (entries.length === 0) {
    return (
      <div>
        <Label label={label} />
        <span className="text-gray-500">{isArray ? "[]" : "{}"}</span>
      </div>
    );
  }

  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="rounded text-left hover:bg-gray-100 dark:hover:bg-gray-800"
      >
        <span aria-hidden="true" className="inline-block w-3 text-gray-500">
          {open ? "▾" : "▸"}
        </span>
        <Label label={label} />
        <span className="text-gray-500">{summary}</span>
      </button>
      {open && (
        <div className="ml-2 border-l border-gray-200 pl-3 dark:border-gray-800">
          {entries.slice(0, limit).map(([key, child]) => (
            <JsonNode
              key={key}
              value={child}
              depth={depth + 1}
              expandDepth={expandDepth}
              label={isArray ? key : JSON.stringify(key)}
            />
          ))}
          {entries.length > limit && (
            <button
              type="button"
              onClick={() => setLimit((value) => value + CHILD_LIMIT * 5)}
              className="mt-1 text-indigo-600 underline dark:text-indigo-400"
            >
              Show {Math.min(entries.length - limit, CHILD_LIMIT * 5)} more of{" "}
              {entries.length - limit} hidden
            </button>
          )}
        </div>
      )}
    </div>
  );
}
