import { randomBytes } from "node:crypto";

import { expect, test } from "@playwright/test";

import { E2E_BASE_URL, e2eEnabled } from "./environment";

test.skip(!e2eEnabled(), "Set E2E=1 and TEST_DATABASE_URL to run the e2e tests.");

test("an LLM call with no list price is marked in the tree, and the header count goes to it", async ({ page }) => {
  // A trace of its own, in the replay project, so the smoke test's list is unchanged.
  const apiKey = process.env.E2E_REPLAY_API_KEY ?? "";
  const traceId = randomBytes(16).toString("hex");
  const at = (ms: number) => new Date(Date.UTC(2026, 2, 1, 10, 0, 0, ms)).toISOString();
  const span = (spanId: string, fields: Record<string, unknown>) => ({
    traceId,
    spanId,
    status: "ok",
    attributes: {},
    ...fields,
  });
  const response = await fetch(`${E2E_BASE_URL}/v1/spans`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      spans: [
        span("b000000000000001", { name: "pricing-agent", kind: "agent", startTime: at(0), endTime: at(900) }),
        // Priced from the list: not marked.
        span("b000000000000002", {
          parentSpanId: "b000000000000001",
          name: "known model",
          kind: "llm",
          startTime: at(10),
          endTime: at(400),
          model: "gpt-4o-mini",
          provider: "openai",
          inputTokens: 120,
          outputTokens: 30,
        }),
        span("b000000000000003", {
          parentSpanId: "b000000000000001",
          name: "unknown model",
          kind: "llm",
          startTime: at(410),
          endTime: at(890),
          model: "gpt-9",
          provider: "openai",
          inputTokens: 120,
          outputTokens: 30,
        }),
      ],
    }),
  });
  expect(response.ok).toBe(true);

  await page.goto(`/traces/${traceId}`);
  await expect(page).toHaveURL(/\/connect$/);
  await page.getByLabel("API key").fill(apiKey);
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(page).toHaveURL(new RegExp(`/traces/${traceId}$`));

  const tree = page.getByRole("tree", { name: "Spans" });
  const unpriced = tree.getByRole("treeitem", { name: /^unknown model, llm, unpriced: no list price for this model, / });
  await expect(unpriced).toContainText("no $");
  await expect(tree.getByRole("treeitem", { name: /^known model, llm, \d/ })).not.toContainText("no $");

  await page.getByRole("button", { name: "1 of 2 LLM calls unpriced" }).click();
  await expect(page).toHaveURL(new RegExp(`/traces/${traceId}\\?span=b000000000000003$`));
  await expect(unpriced).toHaveAttribute("aria-selected", "true");
});
