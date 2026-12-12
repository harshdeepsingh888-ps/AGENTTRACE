import { useState } from "react";

/** Above this many characters, text is cut until the user asks for all of it. */
export const LONG_TEXT_LIMIT = 20_000;

/**
 * Plain text, cut at `limit` characters behind a "Show all" button, so a
 * megabyte-sized prompt does not freeze the page. Rendered as a React text
 * node: markup in it shows as characters.
 */
export function LongText({ text, limit = LONG_TEXT_LIMIT }: { text: string; limit?: number }) {
  const [showAll, setShowAll] = useState(false);
  if (showAll || text.length <= limit) {
    return <>{text}</>;
  }
  return (
    <>
      {text.slice(0, limit)}
      <span className="text-gray-500">…</span>{" "}
      <button
        type="button"
        onClick={() => setShowAll(true)}
        className="rounded border border-gray-300 px-1.5 text-xs text-gray-700 hover:bg-gray-100 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
      >
        Show all {text.length.toLocaleString("en-US")} characters
      </button>
    </>
  );
}
