import { expect, test } from "@playwright/test";

import { e2eEnabled, screenshotPath } from "./environment";

test.skip(!e2eEnabled(), "Set E2E=1 and TEST_DATABASE_URL to run the smoke test.");

test("connect, open the example trace, and find why get_weather failed", async ({ page }, testInfo) => {
  const apiKey = process.env.E2E_API_KEY ?? "";
  const traceId = process.env.E2E_TRACE_ID ?? "";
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

  // Not connected yet: the app sends us to Connect, with the server URL
  // defaulting to the page's own origin.
  await page.goto("/");
  await expect(page).toHaveURL(/\/connect$/);
  await expect(page.getByLabel("Server URL")).toHaveValue(new URL(page.url()).origin);
  await page.getByLabel("API key").fill(apiKey);
  await page.getByRole("button", { name: "Connect" }).click();

  // The list, with the example agent's runs.
  const traceLink = page.locator(`a[href="/traces/${traceId}"]`);
  await expect(traceLink).toHaveText("weather-agent");
  await expect(page.getByRole("table").getByRole("row")).toHaveCount(4);
  await page.screenshot({ path: screenshotPath(testInfo, "trace-list.png") });

  // The trace: five spans, one failed.
  await traceLink.click();
  await expect(page).toHaveURL(new RegExp(`/traces/${traceId}$`));
  const tree = page.getByRole("tree", { name: "Spans" });
  await expect(tree.getByRole("treeitem")).toHaveCount(5);

  await tree.getByRole("treeitem", { name: /^get_weather, tool, failed/ }).click();
  const panel = page.getByRole("region", { name: "Selected span" });
  await expect(panel.getByText("WeatherTimeoutError", { exact: true })).toBeVisible();
  await expect(panel.getByText("weather API timed out for Oslo", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\?span=[0-9a-f]{16}$/);
  await page.screenshot({ path: screenshotPath(testInfo, "trace-detail.png") });

  // The replay snippet fits its box at this width: nothing hidden behind a
  // horizontal scroll.
  await panel.getByRole("button", { name: "Replay from here" }).click();
  const dialog = page.getByRole("dialog", { name: "Replay from get_weather" });
  const snippet = dialog.locator("pre");
  await expect(snippet).toContainText("fromSpanId:");
  const overflow = await snippet.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // Jump to first error hands focus to the tree, on the failed span's row,
  // so the arrow keys go on from there without a click.
  const failedRowId = await tree.getByRole("treeitem", { name: /^get_weather, tool, failed/ }).getAttribute("id");
  await page.getByRole("button", { name: "Jump to first error" }).click();
  await expect(tree).toBeFocused();
  await expect(tree).toHaveAttribute("aria-activedescendant", failedRowId ?? "");
  await page.keyboard.press("ArrowDown");
  await expect(tree).not.toHaveAttribute("aria-activedescendant", failedRowId ?? "");

  // The key never shows up in a URL, and nothing broke or was blocked.
  expect(page.url()).not.toContain(apiKey);
  expect(problems).toEqual([]);
});
