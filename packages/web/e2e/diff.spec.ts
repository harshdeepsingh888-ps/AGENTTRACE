import { expect, test, type Page } from "@playwright/test";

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
