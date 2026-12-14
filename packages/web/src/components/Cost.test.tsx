import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";

import type { PricingInfo } from "../api/types";
import { connectedStorage, fakeFetch, jsonResponse, renderApp, traceSummary } from "../test/helpers";
import { approximate, estimateNote } from "./Cost";
import { servedSummary } from "./ReplayDialog";

const PRICING: PricingInfo = { estimating: true, tableDate: "2026-12-14", overridesTableDate: null };

describe("estimateNote", () => {
  test("names the date of the list prices, and of the server's own prices when it has some", () => {
    expect(estimateNote(PRICING)).toBe("Estimated from list prices dated 2026-12-14");
    expect(estimateNote({ ...PRICING, overridesTableDate: "2027-01-05" })).toBe(
      "Estimated from list prices dated 2026-12-14 and the server's prices file dated 2027-01-05",
    );
    expect(estimateNote(undefined)).toBe("Estimated from list prices");
  });
});

describe("approximate", () => {
  test("marks amounts and changes, never a dash or no change", () => {
    expect(approximate("$0.000048", true)).toBe("≈$0.000048");
    expect(approximate("+$0.0012", true)).toBe("≈+$0.0012");
    expect(approximate("−$0.0012", true)).toBe("≈−$0.0012");
    expect(approximate("<$0.00000001", true)).toBe("≈<$0.00000001");
    expect(approximate("—", true)).toBe("—");
    expect(approximate("no change", true)).toBe("no change");
    expect(approximate("$0.000048", false)).toBe("$0.000048");
  });
});

function listServer(pricing: () => Response) {
  return fakeFetch({
    "/v1/traces": () =>
      jsonResponse({
        traces: [
          traceSummary({ name: "estimated", costUsd: 0.0000483, costSource: "estimated" }),
          traceSummary({ traceId: "1".repeat(32), name: "reported", costUsd: 0.001806, costSource: "reported" }),
          // A server from before cost estimates sends no costSource.
          traceSummary({ traceId: "2".repeat(32), name: "older server", costUsd: 0.0005 }),
        ],
        nextCursor: null,
      }),
    "/v1/pricing": pricing,
  });
}

function rowNamed(name: string) {
  const link = screen.getByRole("link", { name });
  return within(link.closest("tr") as HTMLElement);
}

describe("estimated costs on the trace list", () => {
  test("an estimate shows ≈ and says, on hover, what list prices it comes from", async () => {
    renderApp("/", { fetchImpl: listServer(() => jsonResponse(PRICING)), storage: connectedStorage() });

    await screen.findByRole("link", { name: "estimated" });
    const estimate = rowNamed("estimated").getByText("≈$0.000048");
    await waitFor(() => expect(estimate).toHaveAttribute("title", "Estimated from list prices dated 2026-12-14"));
    expect(rowNamed("reported").getByText("$0.0018")).not.toHaveAttribute("title");
    expect(rowNamed("older server").getByText("$0.0005")).not.toHaveAttribute("title");
  });

  test("a server without /v1/pricing still gets ≈, with no date", async () => {
    renderApp("/", {
      fetchImpl: listServer(() => jsonResponse({ error: { code: "NOT_FOUND", message: "Not found" } }, 404)),
      storage: connectedStorage(),
    });

    await screen.findByRole("link", { name: "estimated" });
    expect(rowNamed("estimated").getByText("≈$0.000048")).toHaveAttribute("title", "Estimated from list prices");
  });

  test("prices are fetched only when an estimate is on the page", async () => {
    const fetchImpl = fakeFetch({
      "/v1/traces": () => jsonResponse({ traces: [traceSummary({ costSource: "reported" })], nextCursor: null }),
    });
    renderApp("/", { fetchImpl, storage: connectedStorage() });

    await screen.findByText("$0.0018");
    expect(fetchImpl.calls.map((call) => call.url.pathname)).not.toContain("/v1/pricing");
  });
});

describe("the replay dialog's summary", () => {
  test("marks the served cost ≈ when the server estimated some of it", () => {
    const plan = { available: true as const, steps: 2, inputTokens: 300, outputTokens: 40, costUsd: 0.000085 };
    expect(servedSummary({ ...plan, costEstimated: false })).toBe("2 steps (340 tokens, $0.000085)");
    expect(servedSummary({ ...plan, costEstimated: true })).toBe("2 steps (340 tokens, ≈$0.000085)");
    expect(servedSummary({ ...plan, costUsd: null, costEstimated: true })).toBe("2 steps (340 tokens)");
  });
});
