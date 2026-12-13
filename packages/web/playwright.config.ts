import { defineConfig } from "@playwright/test";

import { E2E_BASE_URL } from "./e2e/environment";

/**
 * The smoke test: `npm run test:e2e` with TEST_DATABASE_URL set (the script
 * sets E2E=1; `npm run screenshots` also sets UPDATE_SCREENSHOTS=1). The
 * global setup starts the real server on that database and records the
 * example agent's traces; see e2e/global-setup.ts.
 */
export default defineConfig({
  testDir: "./e2e",
  globalSetup: "./e2e/global-setup.ts",
  outputDir: "./test-results",
  workers: 1,
  retries: 0,
  timeout: 60_000,
  reporter: [["list"]],
  use: {
    browserName: "chromium",
    baseURL: E2E_BASE_URL,
    viewport: { width: 1440, height: 900 },
    colorScheme: "light",
    trace: "retain-on-failure",
  },
});
