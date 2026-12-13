import "@testing-library/jest-dom/vitest";

import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

/**
 * jsdom does no layout, so every element is 0 px tall and the virtualized
 * span tree would render no rows. Give the tree a 600 × 800 viewport, the
 * way a browser would.
 */
for (const [property, size] of [
  ["clientHeight", 600],
  ["clientWidth", 800],
] as const) {
  Object.defineProperty(HTMLElement.prototype, property, {
    configurable: true,
    get(this: HTMLElement) {
      return this.getAttribute("role") === "tree" ? size : 0;
    },
  });
}

afterEach(() => {
  cleanup();
});
