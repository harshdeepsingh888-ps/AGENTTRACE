import { expect, test, type Locator, type Page } from "@playwright/test";

import { e2eEnabled, screenshotPath } from "./environment";

test.skip(!e2eEnabled(), "Set E2E=1 and TEST_DATABASE_URL to run the e2e tests.");

/** Console errors, uncaught exceptions and CSP violations on the page. */
async function watchProblems(page: Page): Promise<string[]> {
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") {
      problems.push(`console: ${message.text()}`);
    }
  });
  page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      console.error(`CSP violation: ${event.violatedDirective} blocked ${event.blockedURI}`);
    });
  });
  return problems;
}

/**
 * Where the rendered text of `element` starts a new line, read from the
 * layout: the text before and after each break.
 */
async function lineBreaks(element: Locator): Promise<Array<[string, string]>> {
  return element.evaluate((root) => {
    const chars: Array<{ char: string; top: number | null }> = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const text = node.textContent ?? "";
      for (let index = 0; index < text.length; index += 1) {
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + 1);
        const rect = range.getClientRects()[0];
        // Spaces at the end of a line have no reliable box.
        chars.push({ char: text[index] ?? "", top: /\s/.test(text[index] ?? "") || rect === undefined ? null : rect.top });
      }
    }
    const text = chars.map(({ char }) => char).join("");
    const breaks: Array<[string, string]> = [];
    let lineTop: number | null = null;
    chars.forEach(({ top }, index) => {
      if (top === null) return;
      if (lineTop !== null && top > lineTop + 1) breaks.push([text.slice(0, index), text.slice(index)]);
      lineTop = top;
    });
    return breaks;
  });
}

/** A line break between two letters of one word: not after a space, a separator or at a camel-case hump. */
function breaksAWord(before: string, after: string): boolean {
  const previous = before.at(-1) ?? "";
  const next = after[0] ?? "";
  if (/\s/.test(previous) || /[._/:-]/.test(previous)) return false;
  if (/[a-z0-9]/.test(previous) && /[A-Z]/.test(next)) return false;
  if (/[A-Z]/.test(previous) && /[A-Z]/.test(next) && /[a-z]/.test(after[1] ?? "")) return false;
  return true;
}

for (const colorScheme of ["light", "dark"] as const) {
  test.describe(`in ${colorScheme} mode`, () => {
    test.use({ colorScheme });

    test("from a replay, compare it with its source and jump to the first divergence", async ({ page }, testInfo) => {
      const apiKey = process.env.E2E_REPLAY_API_KEY ?? "";
      const sourceId = process.env.E2E_REPLAY_SOURCE_ID ?? "";
      const replayId = process.env.E2E_REPLAY_TRACE_ID ?? "";
      const problems = await watchProblems(page);

      // The replay's page: Connect first, then back to it.
      await page.goto(`/traces/${replayId}`);
      await expect(page).toHaveURL(/\/connect$/);
      await page.getByLabel("API key").fill(apiKey);
      await page.getByRole("button", { name: "Connect" }).click();
      await expect(page).toHaveURL(new RegExp(`/traces/${replayId}$`));

      const banner = page.getByRole("note", { name: "Replay" });
      await expect(banner).toContainText("Replay of weather-agent from get_weather");
      await banner.getByRole("link", { name: "Compare with source" }).click();
      await expect(page).toHaveURL(new RegExp(`/diff\\?base=${sourceId}&head=${replayId}$`));

      // The summary: what changed, and what the replay saved.
      await expect(page.getByRole("heading", { level: 1, name: "Compare traces" })).toBeVisible();
      await expect(page.getByText(/Head is a replay of base from get_weather/)).toBeVisible();
      const counts = page.getByRole("list", { name: "Span counts" });
      await expect(counts).toContainText("1changed");
      await expect(counts).toContainText("1only in base");
      await expect(counts).toContainText("1served from recording");
      await expect(page.getByTestId("diff-saved")).toContainText("Served 1 step from the recording, saving 80 tokens");

      // Jump to first divergence: the failed get_weather, which now succeeds.
      const tree = page.getByRole("tree", { name: "Aligned spans" });
      const divergence = tree.getByRole("treeitem", {
        name: "get_weather, tool, changed: status, error differ, first divergence",
      });
      await page.getByRole("button", { name: "Jump to first divergence" }).click();
      await expect(tree).toBeFocused();
      await expect(tree).toHaveAttribute("aria-activedescendant", (await divergence.getAttribute("id")) ?? "");
      await expect(divergence).toHaveAttribute("aria-selected", "true");

      const panel = page.getByRole("region", { name: "Selected span pair" });
      await expect(panel.getByText("Differs in: status, error")).toBeVisible();
      await expect(panel.getByRole("row", { name: /^Status/ })).toContainText("errorok");
      await expect(panel.getByRole("row", { name: /^Error/ })).toContainText(
        "WeatherTimeoutError: weather API timed out for Oslo",
      );
      // At every width of the two-column layout, the error wraps between words.
      // A token wider than its column breaks at a sub-word boundary, never
      // between two letters of one word.
      const errorCell = panel.getByRole("row", { name: /^Error/ }).getByRole("cell").first();
      const size = page.viewportSize();
      const midWord: string[] = [];
      for (let width = 1024; width <= 1440; width += 16) {
        await page.setViewportSize({ width, height: size?.height ?? 800 });
        for (const [before, after] of await lineBreaks(errorCell)) {
          if (breaksAWord(before, after)) midWord.push(`${width} px: "${before}|${after}"`);
        }
      }
      expect(midWord).toEqual([]);
      // Where it fits, as at 1440 px, the error type is not split at all.
      const errorType = "WeatherTimeoutError:";
      expect((await lineBreaks(errorCell)).filter(([before]) => before.length < errorType.length)).toEqual([]);
      if (size !== null) await page.setViewportSize(size);
      // Both payloads fetched and compared: the same input, an output only the replay has.
      await expect(panel.getByText("Identical in both runs.")).toBeVisible();
      await expect(panel.getByRole("table", { name: "Output" })).toContainText('"conditions": "light rain"');

      // The arrow keys go on from the divergence without a click.
      await page.keyboard.press("ArrowDown");
      await expect(tree).toHaveAttribute(
        "aria-activedescendant",
        (await tree.getByRole("treeitem", { name: /^get_weather, tool, only in base/ }).getAttribute("id")) ?? "",
      );

      if (colorScheme === "light") {
        await page.screenshot({ path: screenshotPath(testInfo, "diff.png") });
      }
      expect(page.url()).not.toContain(apiKey);
      expect(problems).toEqual([]);
    });
  });
}
