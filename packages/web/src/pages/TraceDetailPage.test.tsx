import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test } from "vitest";

import type { JsonObject, JsonValue, SpanDetail, SpanOutlineNode, TraceOutline } from "../api/types";
import { connectedStorage, fakeFetch, jsonResponse, renderApp } from "../test/helpers";
import { at, exampleOutline, outlineSpan, TRACE_ID } from "../test/spans";

interface Payloads {
  input?: JsonValue;
  output?: JsonValue;
  attributes?: JsonObject;
}

function findSpan(outline: TraceOutline, spanId: string): SpanOutlineNode | undefined {
  const stack = [...outline.spans, ...outline.orphans];
  for (let span = stack.pop(); span !== undefined; span = stack.pop()) {
    if (span.spanId === spanId) {
      return span;
    }
    stack.push(...span.children);
  }
  return undefined;
}

/** A server holding one trace, with payloads per span id. */
function traceServer(outline: TraceOutline, payloads: Record<string, Payloads> = {}) {
  const spanPath = new RegExp(`^/v1/traces/${outline.trace.traceId}/spans/([0-9a-f]+)$`);
  const fetchImpl = fakeFetch({
    [`/v1/traces/${outline.trace.traceId}`]: (url) => {
      expect(url.searchParams.get("payloads")).toBe("false");
      return jsonResponse(outline);
    },
    // The page asks for the trace's replays; it has none.
    "/v1/traces": (url) => {
      expect(url.searchParams.get("replayOf")).toBe(outline.trace.traceId);
      return jsonResponse({ traces: [], nextCursor: null });
    },
    // An estimate's tooltip asks for the price dates.
    "/v1/pricing": () => jsonResponse({ estimating: true, tableDate: "2026-12-14", overridesTableDate: null }),
  });
  const outlineOnly = fetchImpl;
  const withSpans = Object.assign(
    async (input: string, init: RequestInit) => {
      const match = spanPath.exec(new URL(input).pathname);
      if (match?.[1] === undefined) {
        return outlineOnly(input, init);
      }
      outlineOnly.calls.push({ url: new URL(input), init });
      const span = findSpan(outline, match[1]);
      if (span === undefined) {
        return jsonResponse({ error: { code: "NOT_FOUND", message: "Span not found" } }, 404);
      }
      const { children: _children, hasInput: _i, hasOutput: _o, payloadBytes: _p, ...base } = span;
      const extra = payloads[span.spanId] ?? {};
      const detail: SpanDetail = { ...base, attributes: extra.attributes ?? {} };
      if ("input" in extra) detail.input = extra.input;
      if ("output" in extra) detail.output = extra.output;
      return jsonResponse({ span: detail });
    },
    { calls: outlineOnly.calls },
  );
  return withSpans;
}

function treeRow(name: RegExp) {
  return within(screen.getByRole("tree", { name: "Spans" })).getByRole("treeitem", { name });
}

describe("the trace detail page", () => {
  test("shows the trace header and a row per span, without loading any payload", async () => {
    const fetchImpl = traceServer(exampleOutline());
    renderApp(`/traces/${TRACE_ID}`, { fetchImpl, storage: connectedStorage() });

    expect(await screen.findByRole("heading", { level: 1, name: "weather-agent" })).toBeInTheDocument();
    const summary = screen.getByLabelText("Trace summary");
    expect(within(summary).getByText("7.25 s")).toBeInTheDocument();
    expect(within(summary).getByText("412 / 38")).toBeInTheDocument();
    expect(within(summary).getByText(TRACE_ID)).toBeInTheDocument();
    expect(screen.getByText(/The run finished, but 1 span failed along the way/)).toBeInTheDocument();

    const items = within(screen.getByRole("tree", { name: "Spans" })).getAllByRole("treeitem");
    expect(items).toHaveLength(5);
    expect(items[0]).toHaveAttribute("aria-level", "1");
    expect(items[0]).toHaveAttribute("aria-expanded", "true");
    expect(items[1]).toHaveAttribute("aria-level", "2");
    expect(items[2]).toHaveAccessibleName(/get_weather, tool, failed/);
    // The outline and the replays lookup, a list without payloads: no span's payload.
    expect(fetchImpl.calls.map((call) => call.url.pathname).sort()).toEqual(["/v1/traces", `/v1/traces/${TRACE_ID}`]);
  });

  test("a failed span shows its error type, message and stack", async () => {
    const user = userEvent.setup();
    const fetchImpl = traceServer(exampleOutline(), {
      a000000000000003: { input: ["Oslo"], attributes: { "agenttrace.sdk": "ts" } },
    });
    const { router } = renderApp(`/traces/${TRACE_ID}`, { fetchImpl, storage: connectedStorage() });

    await user.click(await screen.findByRole("treeitem", { name: /get_weather, tool, failed/ }));

    const panel = screen.getByRole("region", { name: "Selected span" });
    const error = within(panel).getByRole("alert");
    expect(within(error).getByText("WeatherTimeoutError")).toBeInTheDocument();
    expect(within(error).getByText("weather API timed out for Oslo")).toBeInTheDocument();
    expect(within(error).getByText("Stack trace")).toBeInTheDocument();
    expect(router.state.location.search).toBe("?span=a000000000000003");
    expect(await within(panel).findByText("agenttrace.sdk")).toBeInTheDocument();
  });

  test("Jump to first error selects the failed span, even inside a collapsed parent", async () => {
    const user = userEvent.setup();
    const { router } = renderApp(`/traces/${TRACE_ID}`, {
      fetchImpl: traceServer(exampleOutline()),
      storage: connectedStorage(),
    });

    await user.click(await screen.findByRole("button", { name: "Collapse weather-agent" }));
    expect(within(screen.getByRole("tree")).getAllByRole("treeitem")).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: "Jump to first error" }));

    expect(within(screen.getByRole("tree")).getAllByRole("treeitem")).toHaveLength(5);
    expect(router.state.location.search).toBe("?span=a000000000000003");
    expect(treeRow(/get_weather, tool, failed/)).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tree")).toHaveAttribute("aria-activedescendant", "span-row-a000000000000003");
  });

  test("Jump to first error moves focus to the tree, so the arrow keys go on from the failed span", async () => {
    const user = userEvent.setup();
    renderApp(`/traces/${TRACE_ID}`, {
      fetchImpl: traceServer(exampleOutline()),
      storage: connectedStorage(),
    });

    const jump = await screen.findByRole("button", { name: "Jump to first error" });
    await user.click(jump);

    const tree = screen.getByRole("tree", { name: "Spans" });
    expect(document.activeElement).toBe(tree);
    expect(tree).toHaveAttribute("aria-activedescendant", "span-row-a000000000000003");
    await user.keyboard("{ArrowDown}");
    expect(tree).toHaveAttribute("aria-activedescendant", "span-row-a000000000000004");
  });

  test("the keyboard moves through rows, collapses, expands and selects", async () => {
    const user = userEvent.setup();
    const { router } = renderApp(`/traces/${TRACE_ID}`, {
      fetchImpl: traceServer(exampleOutline()),
      storage: connectedStorage(),
    });

    const tree = await screen.findByRole("tree", { name: "Spans" });
    tree.focus();
    await user.keyboard("{ArrowDown}");
    expect(tree).toHaveAttribute("aria-activedescendant", "span-row-a000000000000001");
    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(router.state.location.search).toBe("?span=a000000000000003");

    await user.keyboard("{ArrowLeft}");
    expect(tree).toHaveAttribute("aria-activedescendant", "span-row-a000000000000001");
    await user.keyboard("{ArrowLeft}");
    expect(within(tree).getAllByRole("treeitem")).toHaveLength(1);
    await user.keyboard("{ArrowRight}");
    expect(within(tree).getAllByRole("treeitem")).toHaveLength(5);
    await user.keyboard("{End}");
    expect(tree).toHaveAttribute("aria-activedescendant", "span-row-a000000000000005");
  });

  test("an output of HTML is shown as literal text, never as markup", async () => {
    const attack = "<img src=x onerror=alert(1)>";
    const outline = exampleOutline();
    renderApp(`/traces/${TRACE_ID}?span=a000000000000004`, {
      fetchImpl: traceServer(outline, {
        a000000000000004: {
          input: { city: attack },
          output: attack,
          attributes: { [attack]: attack },
        },
        a000000000000005: {
          output: { role: "assistant", content: attack },
        },
      }),
      storage: connectedStorage(),
    });

    const panel = await screen.findByRole("region", { name: "Selected span" });
    await within(panel).findByRole("heading", { name: "Output" });
    expect(within(panel).getAllByText(attack, { exact: false }).length).toBeGreaterThanOrEqual(3);
    expect(document.querySelector('img[src="x"]')).toBeNull();
    expect(document.querySelector("[onerror]")).toBeNull();

    // The LLM transcript renders text the same way.
    await userEvent.click(treeRow(/openai.chat.completions.create, llm, 1.93 s/));
    expect(await within(panel).findByText(attack)).toBeInTheDocument();
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });

  test("an LLM span shows a transcript, with Raw JSON a click away", async () => {
    const user = userEvent.setup();
    renderApp(`/traces/${TRACE_ID}?span=a000000000000002`, {
      fetchImpl: traceServer(exampleOutline(), {
        a000000000000002: {
          input: {
            model: "gpt-4o-mini",
            messages: [
              { role: "system", content: "Answer weather questions." },
              { role: "user", content: "Do I need an umbrella in Oslo today?" },
            ],
          },
          output: {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Oslo"}' } },
            ],
          },
        },
      }),
      storage: connectedStorage(),
    });

    const panel = await screen.findByRole("region", { name: "Selected span" });
    expect(await within(panel).findByText("Do I need an umbrella in Oslo today?")).toBeInTheDocument();
    expect(within(panel).getByText("gpt-4o-mini")).toBeInTheDocument();
    // Tool-call arguments are formatted JSON.
    expect(within(panel).getByText('{ "city": "Oslo" }').textContent).toBe('{\n  "city": "Oslo"\n}');

    const inputView = within(panel).getByRole("group", { name: "Input view" });
    await user.click(within(inputView).getByRole("button", { name: "Raw JSON" }));
    expect(within(inputView).getByRole("button", { name: "Raw JSON" })).toHaveAttribute("aria-pressed", "true");
    expect(within(panel).getByText('"messages":')).toBeInTheDocument();
  });

  test("says which fields the SDK truncated", async () => {
    renderApp(`/traces/${TRACE_ID}?span=a000000000000004`, {
      fetchImpl: traceServer(exampleOutline(), {
        a000000000000004: {
          output: { "agenttrace.truncated": true, limitBytes: 65536, preview: '{"rows":[1,2,3' },
          attributes: { "agenttrace.truncated_fields": ["output"] },
        },
      }),
      storage: connectedStorage(),
    });

    expect(await screen.findByRole("note")).toHaveTextContent("Fields truncated by the SDK: output.");
    expect(screen.getByText(/Truncated by the SDK: the output was larger than 65.5 kB/)).toBeInTheDocument();
    expect(screen.getByText('{"rows":[1,2,3')).toBeInTheDocument();
  });

  test("puts orphans in their own section", async () => {
    const outline = exampleOutline();
    outline.orphans = [outlineSpan({ spanId: "b000000000000001", name: "late-arrival", parentSpanId: "ffffffffffffffff" })];
    renderApp(`/traces/${TRACE_ID}`, { fetchImpl: traceServer(outline), storage: connectedStorage() });

    expect(await screen.findByText(/Orphans: 1 span whose parent has not arrived/)).toBeInTheDocument();
    expect(treeRow(/late-arrival/)).toHaveAttribute("aria-level", "1");
  });

  test("renders only the visible rows of a 2,000-span trace", async () => {
    const children = Array.from({ length: 1999 }, (_, index) =>
      outlineSpan({
        spanId: (0x1000 + index).toString(16).padStart(16, "0"),
        name: `step ${index}`,
        startTime: at(index),
        endTime: at(index + 1),
        sequence: index + 2,
      }),
    );
    const root = outlineSpan(
      { spanId: "0000000000000fff", name: "big-agent", startTime: at(0), endTime: at(2000), sequence: 1 },
      children,
    );
    const outline = exampleOutline();
    outline.spans = [root];
    outline.trace = { ...outline.trace, spanCount: 2000, errorCount: 0, durationMs: 2000, endTime: at(2000) };

    renderApp(`/traces/${TRACE_ID}`, { fetchImpl: traceServer(outline), storage: connectedStorage() });

    const tree = await screen.findByRole("tree", { name: "Spans" });
    const rendered = within(tree).getAllByRole("treeitem").length;
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThan(100);
    expect(screen.queryByRole("button", { name: "Jump to first error" })).toBeNull();
  });

  test("an unknown trace says it was not found", async () => {
    renderApp(`/traces/${"f".repeat(32)}`, {
      fetchImpl: fakeFetch({
        [`/v1/traces/${"f".repeat(32)}`]: () =>
          jsonResponse({ error: { code: "NOT_FOUND", message: "Trace not found" } }, 404),
      }),
      storage: connectedStorage(),
    });

    expect(await screen.findByText("Trace not found")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to all traces" })).toBeInTheDocument();
  });

  test("a span id that is not in the trace says so", async () => {
    renderApp(`/traces/${TRACE_ID}?span=0123456789abcdef`, {
      fetchImpl: traceServer(exampleOutline()),
      storage: connectedStorage(),
    });

    await waitFor(() =>
      expect(screen.getByRole("region", { name: "Selected span" })).toHaveTextContent(
        "This trace has no span 0123456789abcdef",
      ),
    );
  });
});

/** The example trace with its first LLM call (a000000000000002) changed. */
function withLlmCall(overrides: Partial<SpanOutlineNode>): TraceOutline {
  const outline = exampleOutline();
  const change = (span: SpanOutlineNode): SpanOutlineNode => ({
    ...(span.spanId === LLM_CALL ? { ...span, ...overrides } : span),
    children: span.children.map(change),
  });
  return { ...outline, spans: outline.spans.map(change) };
}

const LLM_CALL = "a000000000000002";

/** The Cost fact of the selected span, once the panel shows one. */
async function costFact() {
  const panel = await screen.findByRole("region", { name: "Selected span" });
  const label = await within(panel).findByText("Cost", { selector: "dt" });
  return label.nextElementSibling as HTMLElement;
}

describe("a span's cost", () => {
  test("an estimate says the tier or speed it was priced at, and the cache writes by lifetime", async () => {
    renderApp(`/traces/${TRACE_ID}?span=${LLM_CALL}`, {
      fetchImpl: traceServer(withLlmCall({ costUsd: 0.012, costSource: "estimated", costNote: null }), {
        [LLM_CALL]: {
          attributes: {
            "agenttrace.llm.speed": "fast",
            "gen_ai.usage.cache_creation.input_tokens": 1000,
            "anthropic.usage.cache_creation.ephemeral_5m_input_tokens": 600,
            "anthropic.usage.cache_creation.ephemeral_1h_input_tokens": 400,
          },
        },
      }),
      storage: connectedStorage(),
    });

    const cost = await costFact();
    await waitFor(() => expect(cost).toHaveTextContent("≈$0.012 · fastwrites: 600 × 5m, 400 × 1h"));
    expect(within(cost).getByText("writes: 600 × 5m, 400 × 1h")).toBeInTheDocument();
  });

  test("a reported cost names no tier: the server did not price it", async () => {
    renderApp(`/traces/${TRACE_ID}?span=${LLM_CALL}`, {
      fetchImpl: traceServer(withLlmCall({ costUsd: 0.006, costSource: "reported" }), {
        [LLM_CALL]: { attributes: { "agenttrace.llm.service_tier": "priority" } },
      }),
      storage: connectedStorage(),
    });
    const panel = await screen.findByRole("region", { name: "Selected span" });
    // The detail has loaded: its attributes are listed.
    expect(await within(panel).findByText("agenttrace.llm.service_tier")).toBeInTheDocument();
    expect(await costFact()).toHaveTextContent(/^\$0\.006$/);
  });

  test("a span with tokens and no estimate says why instead of a dash", async () => {
    renderApp(`/traces/${TRACE_ID}?span=${LLM_CALL}`, {
      fetchImpl: traceServer(withLlmCall({ model: "gpt-9", costUsd: null, costNote: "unknown_model" })),
      storage: connectedStorage(),
    });

    const note = within(await costFact()).getByText("no list price for this model");
    expect(note).toHaveAttribute("title", "No cost estimate. The price table has no entry for this model (and provider).");
    expect(note).toHaveAttribute("data-cost-note", "unknown_model");
  });

  test("a tier with no price is named once the span's detail arrives", async () => {
    renderApp(`/traces/${TRACE_ID}?span=${LLM_CALL}`, {
      fetchImpl: traceServer(withLlmCall({ costUsd: null, costNote: "tier_unpriced" }), {
        [LLM_CALL]: { attributes: { "agenttrace.llm.service_tier": "priority" } },
      }),
      storage: connectedStorage(),
    });

    expect(await within(await costFact()).findByText("no list price for the priority tier")).toBeInTheDocument();
  });

  test("no cost and no reason, as from a server before cost notes: no Cost row", async () => {
    renderApp(`/traces/${TRACE_ID}?span=${LLM_CALL}`, {
      fetchImpl: traceServer(withLlmCall({ costUsd: null })),
      storage: connectedStorage(),
    });
    const panel = await screen.findByRole("region", { name: "Selected span" });
    expect(await within(panel).findByText("Tokens", { selector: "dt" })).toBeInTheDocument();
    expect(within(panel).queryByText("Cost", { selector: "dt" })).toBeNull();
  });
});

describe("the trace's cost", () => {
  function withCounts(counts: Partial<TraceOutline["trace"]>): TraceOutline {
    const outline = exampleOutline();
    return { ...outline, trace: { ...outline.trace, ...counts } };
  }

  async function costStat() {
    const summary = await screen.findByLabelText("Trace summary");
    return within(summary).getByText("Cost", { selector: "dt" }).nextElementSibling as HTMLElement;
  }

  test("says how many LLM calls the total leaves out, and the most common reason", async () => {
    renderApp(`/traces/${TRACE_ID}`, {
      fetchImpl: traceServer(
        withCounts({
          costUsd: 0.55,
          costSource: "estimated",
          llmSpanCount: 27,
          unpricedLlmSpanCount: 3,
          unpricedCostNote: "unknown_model",
        }),
      ),
      storage: connectedStorage(),
    });

    const cost = await costStat();
    expect(cost).toHaveTextContent("≈$0.55 · 3 of 27 LLM calls unpriced");
    expect(within(cost).getByText("· 3 of 27 LLM calls unpriced")).toHaveAttribute(
      "title",
      "3 of 27 LLM calls have token counts but no cost, so the total leaves them out. Most often: no list price for this model.",
    );
  });

  test("nothing when every LLM call is priced, or the server does not count them", async () => {
    for (const counts of [{ llmSpanCount: 2, unpricedLlmSpanCount: 0, unpricedCostNote: null }, {}]) {
      const view = renderApp(`/traces/${TRACE_ID}`, {
        fetchImpl: traceServer(withCounts({ costUsd: 0.000085, costSource: "reported", ...counts })),
        storage: connectedStorage(),
      });
      expect(await costStat()).toHaveTextContent(/^\$0\.000085$/);
      view.unmount();
    }
  });
});

describe("LLM calls the trace's cost leaves out, in the tree", () => {
  /** The example trace with some spans changed, by span ID. */
  function withSpans(changes: Record<string, Partial<SpanOutlineNode>>, counts: Partial<TraceOutline["trace"]> = {}): TraceOutline {
    const outline = exampleOutline();
    const change = (span: SpanOutlineNode): SpanOutlineNode => ({
      ...span,
      ...changes[span.spanId],
      children: span.children.map(change),
    });
    return { ...outline, trace: { ...outline.trace, ...counts }, spans: outline.spans.map(change) };
  }

  const UNPRICED = { costUsd: null, costSource: null, replayMode: null };
  const COUNTS = { llmSpanCount: 2, unpricedLlmSpanCount: 2, unpricedCostNote: "unknown_model" };

  test("marks each one, with its reason in the row's name: a note, or none for a call stored before notes", async () => {
    renderApp(`/traces/${TRACE_ID}`, {
      fetchImpl: traceServer(
        withSpans(
          {
            a000000000000002: { ...UNPRICED, model: "gpt-9", costNote: "unknown_model" },
            a000000000000005: { ...UNPRICED, costNote: null },
          },
          COUNTS,
        ),
      ),
      storage: connectedStorage(),
    });

    const first = await screen.findByRole("treeitem", {
      name: /^openai\.chat\.completions\.create, llm, unpriced: no list price for this model, /,
    });
    expect(first).toHaveTextContent("no $");
    expect(within(first).getByText("no $")).toHaveAttribute(
      "title",
      "Left out of the trace's cost: no list price for this model",
    );
    expect(treeRow(/^openai\.chat\.completions\.create, llm, unpriced: no cost recorded, /)).toHaveTextContent("no $");
    expect(within(screen.getByRole("tree")).getAllByText("no $")).toHaveLength(2);
    expect(treeRow(/^weather-agent, agent, /)).not.toHaveTextContent("no $");
  });

  test("not a priced call, nor a replay's served step, nor a call from a server that sends no replayMode and no note", async () => {
    const { replayMode: _replayMode, ...older } = UNPRICED;
    renderApp(`/traces/${TRACE_ID}`, {
      fetchImpl: traceServer(
        withSpans({
          a000000000000002: { ...UNPRICED, replayMode: "cached" },
          a000000000000005: older,
        }),
      ),
      storage: connectedStorage(),
    });

    await screen.findByRole("tree", { name: "Spans" });
    expect(within(screen.getByRole("tree")).queryAllByText("no $")).toHaveLength(0);
    expect(within(screen.getByRole("tree")).queryAllByRole("treeitem", { name: /unpriced/ })).toHaveLength(0);
  });

  test("the header's count goes to the first one in the tree, even inside a collapsed parent", async () => {
    const user = userEvent.setup();
    const { router } = renderApp(`/traces/${TRACE_ID}`, {
      fetchImpl: traceServer(
        withSpans(
          {
            a000000000000002: { ...UNPRICED, model: "gpt-9", costNote: "unknown_model" },
            a000000000000005: { ...UNPRICED, model: "gpt-9", costNote: "unknown_model" },
          },
          COUNTS,
        ),
      ),
      storage: connectedStorage(),
    });

    await user.click(await screen.findByRole("button", { name: "Collapse weather-agent" }));
    const jump = screen.getByRole("button", { name: "2 of 2 LLM calls unpriced" });
    expect(jump).toHaveAttribute(
      "title",
      "2 of 2 LLM calls have token counts but no cost, so the total leaves them out. Most often: no list price for this model. Click to go to the first one.",
    );
    await user.click(jump);

    expect(router.state.location.search).toBe("?span=a000000000000002");
    const tree = screen.getByRole("tree", { name: "Spans" });
    expect(within(tree).getAllByRole("treeitem")).toHaveLength(5);
    expect(tree).toHaveAttribute("aria-activedescendant", "span-row-a000000000000002");
    expect(document.activeElement).toBe(tree);
    expect(within(tree).getByRole("treeitem", { selected: true })).toHaveAttribute("id", "span-row-a000000000000002");
  });

  test("with a count but no span the outline can point to, the count is text, not a button", async () => {
    renderApp(`/traces/${TRACE_ID}`, {
      fetchImpl: traceServer(withSpans({}, { llmSpanCount: 2, unpricedLlmSpanCount: 1, unpricedCostNote: null })),
      storage: connectedStorage(),
    });

    expect(await screen.findByText("· 1 of 2 LLM calls unpriced")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /LLM calls? unpriced/ })).toBeNull();
  });
});
