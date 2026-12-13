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
