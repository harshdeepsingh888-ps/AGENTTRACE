import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test } from "vitest";

import { ApiError } from "../api/client";
import { API_KEY_STORAGE_KEY, SERVER_URL_STORAGE_KEY } from "../connection/storage";
import {
  fakeFetch,
  jsonResponse,
  memoryStorage,
  renderApp,
  TEST_BASE_URL,
  TEST_KEY,
  traceSummary,
} from "../test/helpers";
import { describeConnectError } from "./ConnectPage";

async function submit(serverUrl: string, apiKey: string) {
  const user = userEvent.setup();
  const url = await screen.findByLabelText("Server URL");
  await user.clear(url);
  await user.click(url);
  await user.paste(serverUrl);
  if (apiKey !== "") {
    await user.click(screen.getByLabelText("API key"));
    await user.paste(apiKey);
  }
  await user.click(screen.getByRole("button", { name: "Connect" }));
}

describe("Connect", () => {
  test("an unconnected visitor is sent to Connect, with the page's origin as the default URL", async () => {
    const storage = memoryStorage();
    const { router } = renderApp("/", { fetchImpl: fakeFetch({}), storage });

    expect(await screen.findByLabelText("Server URL")).toHaveValue(window.location.origin);
    expect(router.state.location.pathname).toBe("/connect");
  });

  test("a working key is checked with GET /v1/traces?limit=1, stored, and opens the list", async () => {
    const storage = memoryStorage();
    const fetchImpl = fakeFetch({
      "/v1/traces": () => jsonResponse({ traces: [traceSummary()], nextCursor: null }),
    });
    const { router } = renderApp("/", { fetchImpl, storage });

    await submit(`${TEST_BASE_URL}/`, TEST_KEY);

    expect(await screen.findByRole("heading", { name: "Traces" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/");
    expect(fetchImpl.calls[0]?.url.href).toBe(`${TEST_BASE_URL}/v1/traces?limit=1`);
    expect(storage.data.get(SERVER_URL_STORAGE_KEY)).toBe(TEST_BASE_URL);
    expect(storage.data.get(API_KEY_STORAGE_KEY)).toBe(TEST_KEY);
  });

  test("a rejected key says so and stores nothing", async () => {
    const storage = memoryStorage();
    const fetchImpl = fakeFetch({
      "/v1/traces": () => jsonResponse({ error: { code: "UNAUTHORIZED", message: "no" } }, 401),
    });
    renderApp("/connect", { fetchImpl, storage });

    await submit(TEST_BASE_URL, "at_wrong");

    expect(await screen.findByRole("alert")).toHaveTextContent(/rejected this API key/);
    expect(screen.getByRole("alert")).not.toHaveTextContent("at_wrong");
    expect(storage.data.size).toBe(0);
  });

  test("an unreachable server explains the server may be down, or CORS for another origin", async () => {
    const storage = memoryStorage();
    renderApp("/connect", {
      fetchImpl: () => Promise.reject(new TypeError("Failed to fetch")),
      storage,
    });

    await submit(TEST_BASE_URL, TEST_KEY);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(`Could not reach ${TEST_BASE_URL}`);
    expect(alert).toHaveTextContent(/server is running/);
    expect(alert).toHaveTextContent(/CORS/);
    expect(alert).not.toHaveTextContent(TEST_KEY);
  });

  test("a URL that is not an AgentTrace server is called a wrong URL", async () => {
    for (const handler of [
      () => new Response("<!doctype html><title>Some app</title>", { status: 200 }),
      () => jsonResponse({ error: { code: "NOT_FOUND", message: "Route not found" } }, 404),
      () => jsonResponse({ hello: "world" }),
    ]) {
      const storage = memoryStorage();
      const view = renderApp("/connect", { fetchImpl: fakeFetch({ "/v1/traces": handler }), storage });

      await submit(TEST_BASE_URL, TEST_KEY);

      expect(await screen.findByRole("alert")).toHaveTextContent(
        /does not look like an AgentTrace server/,
      );
      expect(storage.data.size).toBe(0);
      view.unmount();
    }
  });

  test("a malformed URL or an empty key is caught before any request", async () => {
    const fetchImpl = fakeFetch({});
    renderApp("/connect", { fetchImpl, storage: memoryStorage() });

    await submit("localhost:4000", TEST_KEY);
    expect(await screen.findByRole("alert")).toHaveTextContent(/starting with http/);

    await userEvent.setup().clear(screen.getByLabelText("API key"));
    await submit(TEST_BASE_URL, "");
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Enter an API key."));
    expect(fetchImpl.calls).toHaveLength(0);
  });
});

describe("describeConnectError for a server on another origin", () => {
  const unreachable = new ApiError("network", "Could not reach the AgentTrace server.", null);

  test("the viewer a server serves can reach only that server", () => {
    const message = describeConnectError(unreachable, "http://other.test:4000", "http://localhost:4000", true);
    expect(message).toContain("This viewer is served by http://localhost:4000 and can only connect to that server.");
    expect(message).not.toMatch(/CORS/);
  });

  test("under the dev server, the other server must allow CORS", () => {
    const message = describeConnectError(unreachable, "http://other.test:4000", "http://localhost:5173", false);
    expect(message).toMatch(/must allow it through CORS/);
  });

  test("the same origin gets neither note", () => {
    const message = describeConnectError(unreachable, "http://localhost:4000", "http://localhost:4000", true);
    expect(message).toBe("Could not reach http://localhost:4000. Check that the server is running and that the URL is right.");
  });
});
