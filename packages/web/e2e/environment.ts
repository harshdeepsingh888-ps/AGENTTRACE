import path from "node:path";
import { fileURLToPath } from "node:url";

import type { TestInfo } from "@playwright/test";

/** The smoke test runs only when asked to, against a throwaway database. */
export function e2eEnabled(): boolean {
  return process.env.E2E === "1" && (process.env.TEST_DATABASE_URL ?? "").trim() !== "";
}

export const E2E_PORT = Number(process.env.E2E_PORT ?? 4100);
export const E2E_BASE_URL = `http://localhost:${E2E_PORT}`;

/** The repository root, from packages/web/e2e. */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const SCREENSHOTS_DIR = path.join(REPO_ROOT, "docs", "screenshots");

/**
 * Where a screenshot goes: the README's copy in docs/screenshots/ only when
 * UPDATE_SCREENSHOTS=1 (npm run screenshots), otherwise the test's own
 * output directory, so a normal run leaves the working tree unchanged.
 */
export function screenshotPath(testInfo: TestInfo, name: string): string {
  return process.env.UPDATE_SCREENSHOTS === "1" ? path.join(SCREENSHOTS_DIR, name) : testInfo.outputPath(name);
}
