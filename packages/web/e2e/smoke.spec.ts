import path from "node:path";

import { expect, test } from "@playwright/test";

import { e2eEnabled, SCREENSHOTS_DIR } from "./environment";

test.skip(!e2eEnabled(), "Set E2E=1 and TEST_DATABASE_URL to run the smoke test.");

test("connect, open the example trace, and find why get_weather failed", async ({ page }) => {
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
  await page.screenshot({ path: path.join(SCREENSHOTS_DIR, "trace-list.png") });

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
  await page.screenshot({ path: path.join(SCREENSHOTS_DIR, "trace-detail.png") });

  // The key never shows up in a URL, and nothing broke or was blocked.
  expect(page.url()).not.toContain(apiKey);
  expect(problems).toEqual([]);
});
