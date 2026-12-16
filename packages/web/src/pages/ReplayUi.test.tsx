import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test } from "vitest";

import type { TraceOutline, TracePage } from "../api/types";
import { connectedStorage, fakeFetch, jsonResponse, renderApp, traceSummary } from "../test/helpers";
import { at, exampleOutline, outlineSpan, TRACE_ID } from "../test/spans";

const REPLAY_ID = "b".repeat(32);
const OTHER_REPLAY_ID = "c".repeat(32);

/** The example trace as a replay of TRACE_ID from its failed get_weather. */
function replayOutline(): TraceOutline {
  const outline = exampleOutline();
  return {
    ...outline,
    trace: { ...outline.trace, traceId: REPLAY_ID, replayOf: { traceId: TRACE_ID, spanId: "a000000000000003" } },
  };
}

function page(traces: TracePage["traces"], nextCursor: string | null = null): TracePage {
  return { traces, nextCursor };
}

/** A server with the given outlines, ?replayOf= answered from `replays`, and 404 for `missing` traces. */
function server(outlines: TraceOutline[], replays: Record<string, TracePage> = {}, missing: string[] = []) {
  const handlers: Parameters<typeof fakeFetch>[0] = {
    "/v1/traces": (url) => {
      const replayOf = url.searchParams.get("replayOf");
      return jsonResponse(replayOf === null ? page([]) : (replays[replayOf] ?? page([])));
    },
  };
  for (const outline of outlines) {
    handlers[`/v1/traces/${outline.trace.traceId}`] = () => jsonResponse(outline);
  }
  for (const traceId of missing) {
    handlers[`/v1/traces/${traceId}`] = () =>
      jsonResponse({ error: { code: "NOT_FOUND", message: `Trace ${traceId} not found` } }, 404);
  }
  return fakeFetch(handlers);
}

describe("replays in the trace list", () => {
  test("a replay has a Replay badge; its link text stays the trace name", async () => {
    renderApp("/", {
      fetchImpl: fakeFetch({
        "/v1/traces": () =>
          jsonResponse(
            page([
              traceSummary({ traceId: REPLAY_ID, replayOf: { traceId: TRACE_ID, spanId: "a000000000000003" } }),
              traceSummary(),
            ]),
          ),
      }),
      storage: connectedStorage(),
    });

    const rows = await screen.findAllByRole("row");
    const replay = within(rows[1] as HTMLElement);
    expect(replay.getByText("Replay")).toHaveAttribute("title", `Replay of trace ${TRACE_ID}`);
    expect(replay.getByRole("link", { name: "weather-agent" })).toHaveAttribute("href", `/traces/${REPLAY_ID}`);
    expect(within(rows[2] as HTMLElement).queryByText("Replay")).not.toBeInTheDocument();
  });
});

describe("replays on the trace detail page", () => {
  test("a replay says what it replays, from which span, and links to the comparison", async () => {
    renderApp(`/traces/${REPLAY_ID}`, { fetchImpl: server([replayOutline(), exampleOutline()]), storage: connectedStorage() });

    const banner = await screen.findByRole("note", { name: "Replay" });
    await waitFor(() => expect(banner).toHaveTextContent("Replay of weather-agent from get_weather"));
    expect(within(banner).getByRole("link", { name: "weather-agent" })).toHaveAttribute("href", `/traces/${TRACE_ID}`);
    expect(within(banner).getByRole("link", { name: "get_weather" })).toHaveAttribute(
      "href",
      `/traces/${TRACE_ID}?span=a000000000000003`,
    );
    expect(within(banner).getByRole("link", { name: "Compare with source" })).toHaveAttribute(
      "href",
      `/diff?base=${TRACE_ID}&head=${REPLAY_ID}`,
    );
  });

  test("a replay whose source this server does not have shows the ids, and no comparison", async () => {
    renderApp(`/traces/${REPLAY_ID}`, {
      fetchImpl: server([replayOutline()], {}, [TRACE_ID]),
      storage: connectedStorage(),
    });

    const banner = await screen.findByRole("note", { name: "Replay" });
    await waitFor(() => expect(banner).toHaveTextContent("This server does not have that trace: it may have been deleted."));
    expect(banner).toHaveTextContent(TRACE_ID);
    expect(within(banner).queryByRole("link")).not.toBeInTheDocument();
  });

  test("a trace with replays lists them, each with a Compare link", async () => {
    const user = userEvent.setup();
    const replays = page([
      traceSummary({ traceId: OTHER_REPLAY_ID, status: "error", startTime: at(9000) }),
      traceSummary({ traceId: REPLAY_ID, startTime: at(8000) }),
    ]);
    renderApp(`/traces/${TRACE_ID}`, {
      fetchImpl: server([exampleOutline()], { [TRACE_ID]: replays }),
      storage: connectedStorage(),
    });

    const toggle = await screen.findByRole("button", { name: "Replays (2)" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);

    const list = screen.getByRole("list", { name: "Replays of this trace" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(within(items[0] as HTMLElement).getByText("Error")).toBeInTheDocument();
    expect(within(items[0] as HTMLElement).getByRole("link", { name: "Compare" })).toHaveAttribute(
      "href",
      `/diff?base=${TRACE_ID}&head=${OTHER_REPLAY_ID}`,
    );
    expect(within(items[1] as HTMLElement).getAllByRole("link")[0]).toHaveAttribute("href", `/traces/${REPLAY_ID}`);
    // Not a replay itself: no banner.
    expect(screen.queryByRole("note", { name: "Replay" })).not.toBeInTheDocument();
  });

  test("more replays than one page shows the count as a lower bound", async () => {
    const many = page(
      Array.from({ length: 50 }, (_, index) => traceSummary({ traceId: index.toString(16).padStart(32, "0") })),
      "next",
    );
    renderApp(`/traces/${TRACE_ID}`, {
      fetchImpl: server([exampleOutline()], { [TRACE_ID]: many }),
      storage: connectedStorage(),
    });

    expect(await screen.findByRole("button", { name: "Replays (50+)" })).toBeInTheDocument();
  });

  test("a trace with no replays shows no Replays control", async () => {
    const fetchImpl = server([exampleOutline()]);
    renderApp(`/traces/${TRACE_ID}`, { fetchImpl, storage: connectedStorage() });

    await screen.findByRole("tree", { name: "Spans" });
    await waitFor(() => expect(fetchImpl.calls.some((call) => call.url.searchParams.has("replayOf"))).toBe(true));
    expect(screen.queryByRole("button", { name: /Replays/ })).not.toBeInTheDocument();
  });
});

describe("Replay from here", () => {
  test("shows the code to run, with both ids, and what will be served from the recording", async () => {
    const user = userEvent.setup();
    renderApp(`/traces/${TRACE_ID}?span=a000000000000003`, {
      fetchImpl: server([exampleOutline()]),
      storage: connectedStorage(),
    });

    const open = await screen.findByRole("button", { name: "Replay from here" });
    await user.click(open);

    const dialog = screen.getByRole("dialog", { name: "Replay from get_weather" });
    expect(dialog).toHaveFocus();
    expect(within(dialog).getByTestId("replay-served")).toHaveTextContent(
      "1 step (200 tokens, $0.000039) will be served from the recording.",
    );
    const code = within(dialog).getByText(/r8\.replay\(/);
    expect(code.textContent).toContain(`  {\n    sourceTraceId: "${TRACE_ID}",\n    fromSpanId: "a000000000000003",\n  },`);
    expect(code.textContent).toContain("console.log(result.traceId, result.divergences);");

    await user.click(within(dialog).getByRole("button", { name: "Copy replay code" }));
    expect(await navigator.clipboard.readText()).toBe(code.textContent);

    // Tab stays in the dialog; Escape closes it and gives focus back.
    await user.tab();
    await user.tab();
    await user.tab();
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(open).toHaveFocus();
  });

  test("a served cost the server estimated shows ≈, with the price date on hover", async () => {
    const outline = exampleOutline();
    const chat = outline.spans[0]?.children.find((span) => span.spanId === "a000000000000002");
    if (chat === undefined) {
      throw new Error("fixture has the first chat");
    }
    chat.costSource = "estimated";
    const inner = server([outline]);
    const fetchImpl = Object.assign(
      async (input: string, init: RequestInit) =>
        new URL(input).pathname === "/v1/pricing"
          ? jsonResponse({ estimating: true, tableDate: "2026-12-14", overridesTableDate: null })
          : inner(input, init),
      { calls: inner.calls },
    );
    const user = userEvent.setup();
    renderApp(`/traces/${TRACE_ID}?span=a000000000000003`, { fetchImpl, storage: connectedStorage() });

    await user.click(await screen.findByRole("button", { name: "Replay from here" }));
    const served = screen.getByTestId("replay-served");
    expect(served).toHaveTextContent("1 step (200 tokens, ≈$0.000039) will be served from the recording.");
    await waitFor(
      () => expect(within(served).getByText("≈$0.000039")).toHaveAttribute("title", "Estimated from list prices dated 2026-12-14"),
      { timeout: 5000 },
    );
  });

  test("from the last call, every earlier call is served; the backdrop closes the dialog", async () => {
    const user = userEvent.setup();
    renderApp(`/traces/${TRACE_ID}?span=a000000000000005`, {
      fetchImpl: server([exampleOutline()]),
      storage: connectedStorage(),
    });

    await user.click(await screen.findByRole("button", { name: "Replay from here" }));
    expect(screen.getByTestId("replay-served")).toHaveTextContent(
      // The two get_weather calls recorded no cost: the total is unknown.
      "3 steps (200 tokens) will be served from the recording.",
    );
    await user.click(screen.getByRole("dialog").parentElement as HTMLElement);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  test("is disabled, with the reason, for a span with no sequence", async () => {
    const outline = exampleOutline();
    const legacy = outlineSpan({ spanId: "a0000000000000ff", name: "legacy step", sequence: null });
    const root = outline.spans[0];
    if (root === undefined) {
      throw new Error("fixture has a root");
    }
    root.children.push({ ...legacy, parentSpanId: root.spanId });
    renderApp(`/traces/${TRACE_ID}?span=a0000000000000ff`, { fetchImpl: server([outline]), storage: connectedStorage() });

    const button = await screen.findByRole("button", { name: "Replay from here" });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(/no sequence number/);
  });
});
