import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test } from "vitest";

import { REVOKED_KEY_NOTICE } from "../connection/ConnectionProvider";
import { API_KEY_STORAGE_KEY, SERVER_URL_STORAGE_KEY } from "../connection/storage";
import {
  connectedStorage,
  fakeFetch,
  jsonResponse,
  renderApp,
  TEST_BASE_URL,
  traceSummary,
} from "../test/helpers";

describe("the trace list", () => {
  test("with no traces, shows how to send the first one instead of a blank page", async () => {
    renderApp("/", {
      fetchImpl: fakeFetch({ "/v1/traces": () => jsonResponse({ traces: [], nextCursor: null }) }),
      storage: connectedStorage(),
    });

    const guide = await screen.findByRole("region", { name: "Send your first trace" });
    expect(within(guide).getByText("npm run example")).toBeInTheDocument();
    expect(within(guide).getByText(/createReincarn8\(\)/)).toBeInTheDocument();
    expect(within(guide).getByText(new RegExp(`REINCARN8_BASE_URL=${TEST_BASE_URL}`))).toBeInTheDocument();
  });

  test("shows each trace's status, name, duration, spans, errors, tokens and cost", async () => {
    renderApp("/", {
      fetchImpl: fakeFetch({
        "/v1/traces": () =>
          jsonResponse({
            traces: [
              traceSummary(),
              traceSummary({
                traceId: "1".repeat(32),
                name: null,
                status: "error",
                errorCount: 0,
                inputTokens: null,
                outputTokens: null,
                costUsd: null,
              }),
            ],
            nextCursor: null,
          }),
      }),
      storage: connectedStorage(),
    });

    const rows = await screen.findAllByRole("row");
    const first = within(rows[1] as HTMLElement);
    expect(first.getByText("OK")).toBeInTheDocument();
    expect(first.getByRole("link", { name: "weather-agent" })).toHaveAttribute(
      "href",
      "/traces/4bf92f3577b34da6a3ce929d0e0e4736",
    );
    expect(first.getByText("7.25 s")).toBeInTheDocument();
    expect(first.getByText("5")).toBeInTheDocument();
    expect(first.getByTitle(/finished, but 1 span\(s\) failed/)).toHaveTextContent("1");
    expect(first.getByText("412 / 38")).toBeInTheDocument();
    expect(first.getByText("$0.0018")).toBeInTheDocument();
    expect(first.getByTitle("2026-01-15 09:30:00.000 UTC")).toBeInTheDocument();

    const second = within(rows[2] as HTMLElement);
    expect(second.getByText("Error")).toBeInTheDocument();
    expect(second.getByText(/unnamed/)).toBeInTheDocument();
    expect(second.getAllByText("—")).toHaveLength(2);
    expect(screen.getByText("2 traces, all shown")).toBeInTheDocument();
  });

  test("filters come from the URL, go to the API, and an empty result offers to clear them", async () => {
    const fetchImpl = fakeFetch({
      "/v1/traces": (url) =>
        jsonResponse({
          traces: url.searchParams.has("status") ? [] : [traceSummary()],
          nextCursor: null,
        }),
    });
    const { router } = renderApp("/?status=error&q=weather", { fetchImpl, storage: connectedStorage() });

    expect(await screen.findByText("No traces match these filters.")).toBeInTheDocument();
    expect(fetchImpl.calls[0]?.url.search).toBe("?limit=50&status=error&q=weather");
    expect(screen.getByRole("button", { name: "Failed" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByLabelText("Search trace names")).toHaveValue("weather");

    await userEvent.setup().click(screen.getByRole("button", { name: "Clear filters" }));

    expect(await screen.findByRole("link", { name: "weather-agent" })).toBeInTheDocument();
    expect(router.state.location.search).toBe("");
  });

  test("typing a search updates ?q= after a pause, and a status button sets ?status=", async () => {
    const fetchImpl = fakeFetch({
      "/v1/traces": () => jsonResponse({ traces: [traceSummary()], nextCursor: null }),
    });
    const { router } = renderApp("/", { fetchImpl, storage: connectedStorage() });
    const user = userEvent.setup();

    // Pasted rather than typed: typing under a loaded test run can pause
    // longer than the debounce between keys.
    await user.click(await screen.findByLabelText("Search trace names"));
    await user.paste("weather");
    await waitFor(() => expect(router.state.location.search).toBe("?q=weather"), { timeout: 3000 });
    await user.click(screen.getByRole("button", { name: "OK" }));

    await waitFor(() => expect(router.state.location.search).toBe("?q=weather&status=ok"));
    await waitFor(() =>
      expect(fetchImpl.calls.at(-1)?.url.search).toBe("?limit=50&status=ok&q=weather"),
    );
  });

  test("a status clicked after the search is in the URL, but before the page re-renders, keeps the search", async () => {
    const fetchImpl = fakeFetch({
      "/v1/traces": () => jsonResponse({ traces: [traceSummary()], nextCursor: null }),
    });
    const { router } = renderApp("/", { fetchImpl, storage: connectedStorage() });
    const user = userEvent.setup();
    const search = await screen.findByLabelText("Search trace names");
    const ok = screen.getByRole("button", { name: "OK" });

    // The router tells its subscribers about a new URL before React renders
    // it, so this click always runs the handler of the previous render.
    let clicks = 0;
    const unsubscribe = router.subscribe((state) => {
      if (clicks === 0 && state.location.search === "?q=weather") {
        clicks += 1;
        ok.click();
      }
    });
    await user.click(search);
    await user.paste("weather");

    await waitFor(() => expect(router.state.location.search).toContain("status=ok"), { timeout: 3000 });
    unsubscribe();
    expect(clicks).toBe(1);
    expect(router.state.location.search).toBe("?q=weather&status=ok");
    expect(search).toHaveValue("weather");
  });

  test("a status clicked while the search is still waiting for a pause ends with both in the URL", async () => {
    const fetchImpl = fakeFetch({
      "/v1/traces": () => jsonResponse({ traces: [traceSummary()], nextCursor: null }),
    });
    const { router } = renderApp("/", { fetchImpl, storage: connectedStorage() });
    const user = userEvent.setup();
    const search = await screen.findByLabelText("Search trace names");

    fireEvent.change(search, { target: { value: "weather" } });
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(router.state.location.search).toBe("?status=ok");

    await waitFor(() => expect(router.state.location.search).toBe("?status=ok&q=weather"), { timeout: 3000 });
    expect(search).toHaveValue("weather");
    // And a later change still starts from that URL.
    await user.click(screen.getByRole("button", { name: "All" }));
    await waitFor(() => expect(router.state.location.search).toBe("?q=weather"));
  });

  test("Load more fetches the next page with nextCursor", async () => {
    const fetchImpl = fakeFetch({
      "/v1/traces": (url) =>
        url.searchParams.get("cursor") === "page-2"
          ? jsonResponse({ traces: [traceSummary({ traceId: "1".repeat(32), name: "older" })], nextCursor: null })
          : jsonResponse({ traces: [traceSummary()], nextCursor: "page-2" }),
    });
    renderApp("/", { fetchImpl, storage: connectedStorage() });

    await userEvent.setup().click(await screen.findByRole("button", { name: "Load 50 more" }));

    expect(await screen.findByRole("link", { name: "older" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "weather-agent" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load 50 more" })).not.toBeInTheDocument();
  });

  test("when the API is down, says so and offers a retry", async () => {
    let down = true;
    const fetchImpl = (input: string, init: RequestInit) =>
      down
        ? Promise.reject(new TypeError("Failed to fetch"))
        : fakeFetch({ "/v1/traces": () => jsonResponse({ traces: [traceSummary()], nextCursor: null }) })(input, init);
    renderApp("/", { fetchImpl, storage: connectedStorage() });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load traces");
    expect(alert).toHaveTextContent(`Could not reach the Reincarn8 server at ${TEST_BASE_URL}`);

    down = false;
    await userEvent.setup().click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("link", { name: "weather-agent" })).toBeInTheDocument();
  });

  test("a revoked key sends the user back to Connect with an explanation, and forgets the key", async () => {
    const storage = connectedStorage();
    const { router } = renderApp("/", {
      fetchImpl: fakeFetch({
        "/v1/traces": () => jsonResponse({ error: { code: "UNAUTHORIZED", message: "revoked" } }, 401),
      }),
      storage,
    });

    expect(await screen.findByText(REVOKED_KEY_NOTICE)).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/connect");
    expect(storage.data.has(API_KEY_STORAGE_KEY)).toBe(false);
    // The server URL stays, to fill in the form.
    expect(storage.data.get(SERVER_URL_STORAGE_KEY)).toBe(TEST_BASE_URL);
    expect(screen.getByLabelText("Server URL")).toHaveValue(TEST_BASE_URL);
  });

  test("Disconnect forgets the key and returns to Connect", async () => {
    const storage = connectedStorage();
    const { router } = renderApp("/", {
      fetchImpl: fakeFetch({ "/v1/traces": () => jsonResponse({ traces: [], nextCursor: null }) }),
      storage,
    });

    await userEvent.setup().click(await screen.findByRole("button", { name: "Disconnect" }));

    await waitFor(() => expect(router.state.location.pathname).toBe("/connect"));
    expect(storage.data.has(API_KEY_STORAGE_KEY)).toBe(false);
  });
});
