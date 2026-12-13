import { useEffect, useLayoutEffect, useRef } from "react";

const ROW_SELECTOR = "[data-row-id]";

/**
 * Keeps the rows the user is looking at in place when rows are added above
 * them (Live inserting new traces at the top). It remembers the first row
 * visible below `topOffset` and, after each change to `rowsKey`, scrolls by
 * however far that row moved. At the very top of the page nothing is
 * adjusted, so new traces simply appear. The page turns off the browser's
 * own scroll anchoring (overflow-anchor: none) so the two never stack.
 */
export function useKeepScrollPosition(rowsKey: unknown, topOffset = 48): void {
  const anchor = useRef<{ id: string; top: number } | null>(null);

  const capture = useRef(() => {
    for (const element of document.querySelectorAll<HTMLElement>(ROW_SELECTOR)) {
      const rect = element.getBoundingClientRect();
      if (rect.bottom > topOffset) {
        anchor.current = { id: element.dataset.rowId ?? "", top: rect.top };
        return;
      }
    }
    anchor.current = null;
  });

  useLayoutEffect(() => {
    const previous = anchor.current;
    if (previous !== null && window.scrollY > 0) {
      // Row ids are trace ids (hex), quoted as a CSS string.
      const element = document.querySelector<HTMLElement>(
        `[data-row-id=${JSON.stringify(previous.id)}]`,
      );
      const moved = element === null ? 0 : element.getBoundingClientRect().top - previous.top;
      if (moved !== 0) {
        window.scrollBy(0, moved);
      }
    }
    capture.current();
  }, [rowsKey]);

  useEffect(() => {
    const onScroll = () => capture.current();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
}
