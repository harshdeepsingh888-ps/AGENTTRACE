import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test } from "vitest";

import type { DiffRow, DiffState, JsonValue, SpanBrief, SpanDetail, TraceDiff } from "../api/types";
import { diffRowDomId } from "../components/DiffTree";
import { connectedStorage, fakeFetch, jsonResponse, renderApp, traceSummary } from "../test/helpers";

const BASE = "a".repeat(32);
const HEAD = "b".repeat(32);
const XSS = '<img src=x onerror="window.__xss=1">';

function brief(spanId: string, name: string, overrides: Partial<SpanBrief> = {}): SpanBrief {
  return {
    spanId,
    parentSpanId: null,
    name,
    kind: "tool",
    status: "ok",
    startTime: "2026-01-01T00:00:00.000Z",
    endTime: "2026-01-01T00:00:01.000Z",
    durationMs: 1000,
    sequence: 1,
    error: null,
    model: null,
    provider: null,
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    hasInput: true,
    hasOutput: true,
    replayMode: null,
    ...overrides,
  };
}

const NO_DELTAS = { durationMs: null, inputTokens: null, outputTokens: null, costUsd: null };

function row(
  depth: number,
  state: DiffState,
  base: SpanBrief | null,
  head: SpanBrief | null,
  extra: Partial<DiffRow> = {},
): DiffRow {
  return {
    key: `${base?.spanId ?? "-"}:${head?.spanId ?? "-"}`,
    depth,
    base,
    head,
    state,
    changes: [],
    deltas: base !== null && head !== null ? { ...NO_DELTAS, durationMs: head.durationMs - base.durationMs } : NO_DELTAS,
    ...extra,
  };
}

// The example agent, replayed from its failed get_weather with a fixed API.
const ROWS: DiffRow[] = [
  row(0, "changed", brief("a000000000000001", "weather-agent", { kind: "agent" }), brief("b000000000000001", "weather-agent", { kind: "agent", durationMs: 1200, replayMode: "live" }), { changes: ["output"] }),
  row(1, "cached", brief("a000000000000002", "chat", { kind: "llm", inputTokens: 180, outputTokens: 20, costUsd: 0.000039 }), brief("b000000000000002", "chat", { kind: "llm", durationMs: 0, replayMode: "cached" })),
  row(1, "changed", brief("a000000000000003", "get_weather", { status: "error", error: { type: "WeatherTimeoutError", message: "weather API timed out for Oslo" }, hasOutput: false }), brief("b000000000000003", "get_weather", { durationMs: 40, replayMode: "live" }), { changes: ["status", "error"] }),
  row(1, "removed", brief("a000000000000004", "get_weather"), null),
  row(1, "changed", brief("a000000000000005", "chat", { kind: "llm", inputTokens: 232 }), brief("b000000000000005", "chat", { kind: "llm", inputTokens: 210, replayMode: "live" }), { changes: ["input", "output"] }),
  row(1, "added", null, brief("b000000000000006", "notify", { replayMode: "live" })),
];

function diffFixture(overrides: Partial<TraceDiff> = {}, rows: DiffRow[] = ROWS): TraceDiff {
  const counts: Record<DiffState, number> = { same: 0, changed: 0, added: 0, removed: 0, cached: 0, skipped: 0 };
  for (const each of rows) {
    counts[each.state] += 1;
  }
  return {
    relation: "replay",
    base: traceSummary({ traceId: BASE, name: "weather-agent", durationMs: 7250, inputTokens: 412, outputTokens: 38, costUsd: 0.000085 }),
    head: traceSummary({
      traceId: HEAD,
      name: "weather-agent",
      durationMs: 1200,
      inputTokens: 210,
      outputTokens: 18,
      costUsd: 0.000041,
      replayOf: { traceId: BASE, spanId: "a000000000000003" },
    }),
    summary: {
      counts,
      totals: {
        base: { durationMs: 7250, inputTokens: 412, outputTokens: 38, costUsd: 0.000085 },
        head: { durationMs: 1200, inputTokens: 210, outputTokens: 18, costUsd: 0.000041 },
        delta: { durationMs: -6050, inputTokens: -202, outputTokens: -20, costUsd: -0.000044 },
      },
      saved: { durationMs: 1190, inputTokens: 180, outputTokens: 20, costUsd: 0.000039 },
      firstDivergence: "a000000000000003:b000000000000003",
    },
    rows,
    ...overrides,
  };
}

interface SpanPayloads {
  input?: JsonValue;
  output?: JsonValue;
}

/** A server answering /v1/diff with `diff`, and each span's payloads from `payloads`. */
function diffServer(diff: TraceDiff, payloads: Record<string, SpanPayloads> = {}) {
  const inner = fakeFetch({
    "/v1/diff": (url) => {
      expect(url.searchParams.get("base")).toBe(diff.base.traceId);
      expect(url.searchParams.get("head")).toBe(diff.head.traceId);
      return jsonResponse(diff);
    },
  });
  const spanPath = /^\/v1\/traces\/([0-9a-f]{32})\/spans\/([0-9a-f]{16})$/;
  return Object.assign(
    async (input: string, init: RequestInit) => {
      const match = spanPath.exec(new URL(input).pathname);
      if (match === null) {
        return inner(input, init);
      }
      inner.calls.push({ url: new URL(input), init });
      const [, traceId, spanId] = match as unknown as [string, string, string];
      const side = traceId === diff.base.traceId ? "base" : "head";
      const span = diff.rows.map((each) => each[side]).find((each) => each?.spanId === spanId);
      if (span === undefined || span === null) {
        return jsonResponse({ error: { code: "NOT_FOUND", message: "Span not found" } }, 404);
      }
      const detail: SpanDetail = {
        traceId,
        spanId,
        parentSpanId: span.parentSpanId,
        name: span.name,
        kind: span.kind,
        status: span.status,
        startTime: span.startTime,
        endTime: span.endTime,
        durationMs: span.durationMs,
        sequence: span.sequence,
        error: span.error === null ? null : { type: span.error.type ?? undefined, message: span.error.message ?? "" },
        model: span.model,
        provider: span.provider,
        inputTokens: span.inputTokens,
        outputTokens: span.outputTokens,
        costUsd: span.costUsd,
        attributes: {},
        ...payloads[spanId],
      };
      return jsonResponse({ span: detail });
    },
    { calls: inner.calls },
  );
}

const PATH = `/diff?base=${BASE}&head=${HEAD}`;
const ORIGINAL_SCROLL_TO = Element.prototype.scrollTo;
const ORIGINAL_SCROLL = (["scrollTop", "scrollHeight"] as const).map(
  (property) => [property, Object.getOwnPropertyDescriptor(Element.prototype, property)] as const,
);

afterEach(() => {
  Element.prototype.scrollTo = ORIGINAL_SCROLL_TO;
  for (const [property, descriptor] of ORIGINAL_SCROLL) {
    if (descriptor !== undefined) {
      Object.defineProperty(Element.prototype, property, descriptor);
    }
  }
});

function tree() {
  return screen.getByRole("tree", { name: "Aligned spans" });
}

describe("the diff page", () => {
  test("summarizes the comparison: relation, counts, totals with their change, and what the replay saved", async () => {
    renderApp(PATH, { fetchImpl: diffServer(diffFixture()), storage: connectedStorage() });

    expect(await screen.findByRole("heading", { level: 1, name: "Compare traces" })).toBeInTheDocument();
    expect(screen.getByText(/Head is a replay of base/)).toHaveTextContent(/from get_weather/);
    const counts = screen.getByRole("list", { name: "Span counts" });
    expect(within(counts).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "3changed",
      "1only in head",
      "1only in base",
      "1served from recording",
      "0same",
    ]);
    const totals = within(screen.getByRole("table", { name: "Totals" }));
    expect(totals.getByRole("row", { name: /Duration/ })).toHaveTextContent("7.25 s1.2 s−6.05 s");
    expect(totals.getByRole("row", { name: /Cost/ })).toHaveTextContent("$0.000085$0.000041−$0.000044");
    expect(screen.getByTestId("diff-saved")).toHaveTextContent(
      "Served 1 step from the recording, saving 200 tokens, $0.000039 and 1.19 s.",
    );
    const cards = screen.getAllByRole("link", { name: "weather-agent" });
    expect(cards.map((link) => link.getAttribute("href"))).toEqual([`/traces/${BASE}`, `/traces/${HEAD}`]);
  });

  test("savings leave out what the recording does not know, such as the cost of an unpriced model", async () => {
    const summary = diffFixture().summary;
    renderApp(PATH, {
      fetchImpl: diffServer(diffFixture({ summary: { ...summary, saved: { ...NO_DELTAS, inputTokens: 62, outputTokens: 18, durationMs: 34 } } })),
      storage: connectedStorage(),
    });

    expect(await screen.findByTestId("diff-saved")).toHaveTextContent(
      "Served 1 step from the recording, saving 80 tokens and 34 ms.",
    );
  });

  test("estimated costs are marked ≈ in the saving, the totals and the row panel, with the price date", async () => {
    const fixture = diffFixture();
    const estimated = diffFixture({
      summary: {
        ...fixture.summary,
        totals: {
          base: { ...fixture.summary.totals.base, costSource: "estimated" },
          head: { ...fixture.summary.totals.head, costSource: "reported" },
          delta: { ...fixture.summary.totals.delta, costSource: "estimated" },
        },
        saved: { durationMs: 30, inputTokens: 62, outputTokens: 18, costUsd: 0.00004, costSource: "estimated" },
      },
      rows: ROWS.map((each) =>
        each.base?.spanId === "a000000000000002"
          ? { ...each, base: { ...each.base, costSource: "estimated" as const } }
          : each,
      ),
    });
    const inner = diffServer(estimated);
    const fetchImpl = Object.assign(
      async (input: string, init: RequestInit) =>
        new URL(input).pathname === "/v1/pricing"
          ? jsonResponse({ estimating: true, tableDate: "2026-12-14", overridesTableDate: null })
          : inner(input, init),
      { calls: inner.calls },
    );
    const user = userEvent.setup();
    renderApp(PATH, { fetchImpl, storage: connectedStorage() });

    const saved = await screen.findByTestId("diff-saved", undefined, { timeout: 5000 });
    expect(saved).toHaveTextContent("Served 1 step from the recording, saving 80 tokens, ≈$0.00004 and 30 ms.");
    await waitFor(
      () => expect(within(saved).getByText("≈$0.00004")).toHaveAttribute("title", "Estimated from list prices dated 2026-12-14"),
      { timeout: 5000 },
    );
    const totals = within(screen.getByRole("table", { name: "Totals" }));
    expect(totals.getByRole("row", { name: /Cost/ })).toHaveTextContent("≈$0.000085$0.000041≈−$0.000044");

    await user.click(within(tree()).getByRole("treeitem", { name: /^chat, llm, served from recording/ }));
    const panel = await screen.findByRole("region", { name: "Selected span pair" });
    // Base estimated; the served head span has no cost.
    expect(within(panel).getByRole("row", { name: /Cost/ })).toHaveTextContent("≈$0.000039—");
    expect(within(panel).getByText("≈$0.000039")).toHaveAttribute("title", "Estimated from list prices dated 2026-12-14");
  });

  test("an unrelated comparison says how spans were matched, and shows no savings", async () => {
    renderApp(PATH, {
      fetchImpl: diffServer(diffFixture({ relation: "unrelated", summary: { ...diffFixture().summary, saved: null } })),
      storage: connectedStorage(),
    });

    expect(await screen.findByText(/Unrelated traces: spans are matched by their place in the tree/)).toBeInTheDocument();
    expect(screen.queryByTestId("diff-saved")).not.toBeInTheDocument();
  });

  test("each row says its state in words, and names what differs", async () => {
    renderApp(PATH, { fetchImpl: diffServer(diffFixture()), storage: connectedStorage() });

    const items = within(await screen.findByRole("tree", { name: "Aligned spans" })).getAllByRole("treeitem");
    expect(items.map((item) => item.getAttribute("aria-label"))).toEqual([
      "weather-agent, agent, changed: output differ",
      "chat, llm, served from recording",
      "get_weather, tool, changed: status, error differ, first divergence",
      "get_weather, tool, only in base",
      "chat, llm, changed: input, output differ",
      "notify, tool, only in head",
    ]);
    expect(items[0]).toHaveAttribute("aria-level", "1");
    expect(items[0]).toHaveAttribute("aria-expanded", "true");
    expect(items[2]).toHaveAttribute("aria-level", "2");
    expect(items[2]).toHaveAttribute("aria-posinset", "2");
    expect(items[2]).toHaveAttribute("aria-setsize", "5");
    expect(within(items[2] as HTMLElement).getByText("first divergence")).toBeInTheDocument();
  });

  test("Jump to first divergence opens its branch, selects it and hands focus to the tree", async () => {
    const user = userEvent.setup();
    const { router } = renderApp(PATH, { fetchImpl: diffServer(diffFixture()), storage: connectedStorage() });

    // Collapse the root first: the divergence is inside it.
    await user.click(await screen.findByRole("button", { name: "Collapse weather-agent" }));
    expect(within(tree()).getAllByRole("treeitem")).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: "Jump to first divergence" }));

    expect(within(tree()).getAllByRole("treeitem")).toHaveLength(6);
    expect(tree()).toHaveFocus();
    expect(tree()).toHaveAttribute("aria-activedescendant", diffRowDomId("a000000000000003:b000000000000003"));
    expect(router.state.location.search).toContain("row=a000000000000003%3Ab000000000000003");
    const panel = screen.getByRole("region", { name: "Selected span pair" });
    expect(within(panel).getByText("Differs in: status, error")).toBeInTheDocument();
    const errorRow = within(panel).getByRole("row", { name: /Error/ });
    expect(errorRow).toHaveTextContent("WeatherTimeoutError: weather API timed out for Oslo");
    // The error type wraps whole, or between its parts, never mid-word.
    const errorType = within(errorRow).getByText("WeatherTimeoutError:");
    expect(errorType).toHaveClass("inline-block");
    expect(errorType.innerHTML).toBe("Weather<wbr>Timeout<wbr>Error:");
  });

  test("the keyboard moves through rows, opens and closes branches, and selects", async () => {
    const user = userEvent.setup();
    const { router } = renderApp(PATH, { fetchImpl: diffServer(diffFixture()), storage: connectedStorage() });
    const active = () => tree().getAttribute("aria-activedescendant");

    (await screen.findByRole("tree", { name: "Aligned spans" })).focus();
    await user.keyboard("{ArrowDown}");
    expect(active()).toBe(diffRowDomId("a000000000000001:b000000000000001"));
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(active()).toBe(diffRowDomId("a000000000000003:b000000000000003"));
    await user.keyboard("{End}");
    expect(active()).toBe(diffRowDomId("-:b000000000000006"));
    await user.keyboard("{Home}");
    expect(active()).toBe(diffRowDomId("a000000000000001:b000000000000001"));

    await user.keyboard("{ArrowLeft}");
    expect(within(tree()).getAllByRole("treeitem")).toHaveLength(1);
    await user.keyboard("{ArrowRight}");
    expect(within(tree()).getAllByRole("treeitem")).toHaveLength(6);
    await user.keyboard("{ArrowRight}");
    expect(active()).toBe(diffRowDomId("a000000000000002:b000000000000002"));
    await user.keyboard("{ArrowLeft}");
    expect(active()).toBe(diffRowDomId("a000000000000001:b000000000000001"));

    await user.keyboard("{ArrowDown}{Enter}");
    expect(router.state.location.search).toContain("row=a000000000000002%3Ab000000000000002");
    await user.keyboard("{ArrowDown} ");
    expect(router.state.location.search).toContain("row=a000000000000003%3Ab000000000000003");
  });

  test("a selected pair shows input and output side by side, payloads as text", async () => {
    const user = userEvent.setup();
    const fetchImpl = diffServer(diffFixture(), {
      a000000000000005: { input: { messages: ["What is the weather?", XSS], z: 1 }, output: "It is raining." },
      b000000000000005: { input: { z: 1, messages: ["What is the weather?", "4°C"] }, output: "It is 4°C." },
    });
    renderApp(PATH, { fetchImpl, storage: connectedStorage() });

    await user.click(await screen.findByRole("treeitem", { name: /^chat, llm, changed/ }));

    const input = await screen.findByRole("table", { name: "Input" });
    const changed = input.querySelectorAll('tr[data-line="changed"]');
    expect(changed).toHaveLength(1);
    expect(changed[0]).toHaveTextContent(`−removed ${JSON.stringify(XSS)}`);
    expect(changed[0]).toHaveTextContent('+added "4°C"');
    // Keys are sorted, so "z" is on the same line on both sides and unchanged.
    expect(input.querySelectorAll('tr[data-line="same"]').length).toBeGreaterThan(0);
    // The markup in the payload is text, never an element.
    expect(document.querySelector('img[src="x"]')).toBeNull();
    expect((window as unknown as { __xss?: number }).__xss).toBeUndefined();

    const output = screen.getByRole("table", { name: "Output" });
    expect(output).toHaveTextContent('"It is raining."');
    expect(output).toHaveTextContent('"It is 4°C."');
    const spanCalls = fetchImpl.calls.filter((call) => call.url.pathname.includes("/spans/"));
    expect(spanCalls.map((call) => call.url.pathname).sort()).toEqual([
      `/v1/traces/${BASE}/spans/a000000000000005`,
      `/v1/traces/${HEAD}/spans/b000000000000005`,
    ]);
  });

  test("not recorded is said, not drawn as an empty payload; one-sided rows fetch one span", async () => {
    const user = userEvent.setup();
    const fetchImpl = diffServer(diffFixture(), {
      a000000000000003: { input: { city: "Oslo" } },
      b000000000000003: { input: { city: "Oslo" }, output: { tempC: 4 } },
      b000000000000006: { input: null },
    });
    renderApp(PATH, { fetchImpl, storage: connectedStorage() });

    await user.click(await screen.findByRole("treeitem", { name: /^get_weather, tool, changed/ }));
    const panel = screen.getByRole("region", { name: "Selected span pair" });
    await within(panel).findByRole("table", { name: "Input" });
    expect(within(panel).getByText("Identical in both runs.")).toBeInTheDocument();
    expect(within(panel).getByText("Not recorded in base.")).toBeInTheDocument();
    expect(within(panel).getByRole("table", { name: "Output" })).toHaveTextContent("Base (none)");

    await user.click(screen.getByRole("treeitem", { name: /^notify/ }));
    // JSON null was recorded: it is shown as null, not as "not recorded".
    const input = await within(panel).findByRole("table", { name: "Input" });
    expect(input).toHaveTextContent("null");
    expect(within(panel).getByText("Not recorded.")).toBeInTheDocument();
    expect(
      fetchImpl.calls.filter((call) => call.url.pathname.endsWith("b000000000000006")).map((call) => call.url.pathname),
    ).toEqual([`/v1/traces/${HEAD}/spans/b000000000000006`]);
    expect(fetchImpl.calls.some((call) => call.url.pathname.includes(`${BASE}/spans/-`))).toBe(false);
  });

  test("names with markup render as text in the tree and the panel", async () => {
    const user = userEvent.setup();
    const rows = [row(0, "added", null, brief("b000000000000001", XSS))];
    renderApp(PATH, { fetchImpl: diffServer(diffFixture({}, rows)), storage: connectedStorage() });

    await user.click(await screen.findByRole("treeitem", { name: new RegExp(`^${XSS.slice(0, 8)}`) }));
    expect(screen.getAllByText(XSS).length).toBeGreaterThan(0);
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });

  test("2,000 rows render a few dozen rows into the DOM, and scrolling finds the last", async () => {
    // jsdom does not scroll (scrollTop is always 0) or lay out (scrollHeight
    // is 0): keep a scroll offset per element, fire "scroll" on scrollTo,
    // and give the tree the height of its virtual content, as a browser does.
    const offsets = new WeakMap<Element, number>();
    Object.defineProperty(Element.prototype, "scrollHeight", {
      configurable: true,
      get(this: Element) {
        const content = this.getAttribute("role") === "tree" ? this.firstElementChild : null;
        return content instanceof HTMLElement ? Number.parseFloat(content.style.height) || 0 : 0;
      },
    });
    Object.defineProperty(Element.prototype, "scrollTop", {
      configurable: true,
      get(this: Element) {
        return offsets.get(this) ?? 0;
      },
      set(this: Element, value: number) {
        offsets.set(this, value);
      },
    });
    Element.prototype.scrollTo = function scrollTo(this: Element, options?: ScrollToOptions | number) {
      if (typeof options === "object" && options.top !== undefined) {
        this.scrollTop = options.top;
        this.dispatchEvent(new Event("scroll"));
      }
    };
    const user = userEvent.setup();
    const rows = Array.from({ length: 2000 }, (_, index) =>
      row(index === 0 ? 0 : 1, index % 7 === 0 ? "changed" : "same", brief(`a${index.toString(16).padStart(15, "0")}`, `step-${index}`), brief(`b${index.toString(16).padStart(15, "0")}`, `step-${index}`)),
    );
    renderApp(PATH, {
      fetchImpl: diffServer(diffFixture({ summary: { ...diffFixture().summary, firstDivergence: rows[1999]?.key ?? null } }, rows)),
      storage: connectedStorage(),
    });

    const items = within(await screen.findByRole("tree", { name: "Aligned spans" })).getAllByRole("treeitem");
    expect(items.length).toBeGreaterThan(10);
    expect(items.length).toBeLessThan(60);

    await user.click(screen.getByRole("button", { name: "Jump to first divergence" }));
    await waitFor(() =>
      expect(document.getElementById(diffRowDomId(rows[1999]?.key ?? ""))).toHaveAccessibleName(/^step-1999/),
    );
    expect(within(tree()).getAllByRole("treeitem").length).toBeLessThan(60);
  });

  test("identical runs say so instead of offering a jump", async () => {
    const rows = [row(0, "same", brief("a000000000000001", "agent"), brief("b000000000000001", "agent"))];
    renderApp(PATH, {
      fetchImpl: diffServer(diffFixture({ summary: { ...diffFixture().summary, firstDivergence: null } }, rows)),
      storage: connectedStorage(),
    });

    expect(await screen.findByText("No divergence: the runs match span for span.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Jump to first divergence" })).not.toBeInTheDocument();
  });

  test("a missing trace is a not-found page; bad ids never reach the API", async () => {
    const fetchImpl = fakeFetch({
      "/v1/diff": () => jsonResponse({ error: { code: "NOT_FOUND", message: `Trace ${HEAD} not found` } }, 404),
    });
    renderApp(PATH, { fetchImpl, storage: connectedStorage() });
    expect(await screen.findByText("Trace not found")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(/was not found/);

    const none = fakeFetch({});
    cleanup();
    renderApp(`/diff?base=${BASE}&head=nope`, { fetchImpl: none, storage: connectedStorage() });
    expect(await screen.findByRole("alert")).toHaveTextContent("This page needs two trace IDs");
    expect(none.calls).toEqual([]);
  });
});

describe("LLM calls the totals leave out", () => {
  function withUnpriced(base: number, head: number, overrides: Partial<TraceDiff> = {}): TraceDiff {
    const fixture = diffFixture(overrides);
    return {
      ...fixture,
      base: { ...fixture.base, llmSpanCount: 5, unpricedLlmSpanCount: base, unpricedCostNote: base > 0 ? "unknown_model" : null },
      head: { ...fixture.head, llmSpanCount: 4, unpricedLlmSpanCount: head, unpricedCostNote: head > 0 ? "tier_unpriced" : null },
    };
  }

  test("each side's total says how many, with the reason on hover, and the saving says the totals leave them out", async () => {
    renderApp(PATH, { fetchImpl: diffServer(withUnpriced(2, 1)), storage: connectedStorage() });

    const totals = within(await screen.findByRole("table", { name: "Totals" }));
    const cost = totals.getByRole("row", { name: /Cost/ });
    expect(cost).toHaveTextContent("$0.000085 · 2 unpriced$0.000041 · 1 unpriced−$0.000044");
    expect(within(cost).getByText("· 2 unpriced")).toHaveAttribute(
      "title",
      "2 of 5 LLM calls have token counts but no cost, so the total leaves them out. Most often: no list price for this model.",
    );
    expect(within(cost).getByText("· 1 unpriced")).toHaveAttribute(
      "title",
      "1 of 4 LLM calls has token counts but no cost, so the total leaves it out. Why: no list price for this tier or speed.",
    );
    expect(screen.getByTestId("diff-saved")).toHaveTextContent(
      "Served 1 step from the recording, saving 200 tokens, $0.000039 and 1.19 s. The totals leave out 3 LLM calls with no price (2 in base, 1 in head).",
    );
  });

  test("only the side that leaves calls out is marked", async () => {
    renderApp(PATH, { fetchImpl: diffServer(withUnpriced(0, 1)), storage: connectedStorage() });

    const cost = within(await screen.findByRole("table", { name: "Totals" })).getByRole("row", { name: /Cost/ });
    expect(cost).toHaveTextContent("$0.000085$0.000041 · 1 unpriced−$0.000044");
    expect(screen.getByTestId("diff-unpriced")).toHaveTextContent("The totals leave out 1 LLM call with no price (in head).");
  });

  test("nothing when every call is priced, or the server does not count them", async () => {
    for (const diff of [withUnpriced(0, 0), diffFixture()]) {
      const view = renderApp(PATH, { fetchImpl: diffServer(diff), storage: connectedStorage() });
      const cost = within(await screen.findByRole("table", { name: "Totals" })).getByRole("row", { name: /Cost/ });
      expect(cost).toHaveTextContent(/^Cost\$0\.000085\$0\.000041−\$0\.000044$/);
      expect(screen.queryByTestId("diff-unpriced")).not.toBeInTheDocument();
      view.unmount();
    }
  });

  test("an unrelated comparison has no saving to caution, so each side's total carries it alone", async () => {
    renderApp(PATH, {
      fetchImpl: diffServer(withUnpriced(2, 0, { relation: "unrelated", summary: { ...diffFixture().summary, saved: null } })),
      storage: connectedStorage(),
    });

    const cost = within(await screen.findByRole("table", { name: "Totals" })).getByRole("row", { name: /Cost/ });
    expect(cost).toHaveTextContent("$0.000085 · 2 unpriced$0.000041−$0.000044");
    expect(screen.queryByTestId("diff-unpriced")).not.toBeInTheDocument();
  });
});
