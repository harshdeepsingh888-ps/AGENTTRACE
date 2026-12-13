import { render } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";

import type { FetchLike } from "../api/client";
import type { TraceSummary } from "../api/types";
import { AppProviders } from "../connection/ConnectionProvider";
import {
  API_KEY_STORAGE_KEY,
  SERVER_URL_STORAGE_KEY,
  type KeyValueStorage,
} from "../connection/storage";
import { routes } from "../routes";

export const TEST_BASE_URL = "http://agenttrace.test";
export const TEST_KEY = "at_test_0123456789abcdef";

export function memoryStorage(initial: Record<string, string> = {}): KeyValueStorage & {
  data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

/** Storage as it is after a successful connect. */
export function connectedStorage() {
  return memoryStorage({ [SERVER_URL_STORAGE_KEY]: TEST_BASE_URL, [API_KEY_STORAGE_KEY]: TEST_KEY });
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export interface FetchCall {
  url: URL;
  init: RequestInit;
}

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;

/**
 * A fetch that answers by path. Each call is recorded; a path with no
 * handler fails the test loudly with a 599.
 */
export function fakeFetch(handlers: Record<string, Handler>): FetchLike & { calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl = async (input: string, init: RequestInit) => {
    const url = new URL(input);
    calls.push({ url, init });
    const handler = handlers[url.pathname];
    if (handler === undefined) {
      return jsonResponse({ error: { code: "TEST", message: `no handler for ${url.pathname}` } }, 599);
    }
    return handler(url, init);
  };
  return Object.assign(fetchImpl, { calls });
}

export function renderApp(
  path: string,
  { fetchImpl, storage }: { fetchImpl: FetchLike; storage: KeyValueStorage },
) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const view = render(
    <AppProviders storage={storage} fetchImpl={fetchImpl} retryDelayMs={0}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return { router, ...view };
}

export function traceSummary(overrides: Partial<TraceSummary> = {}): TraceSummary {
  return {
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    name: "weather-agent",
    rootSpanId: "00f067aa0ba902b7",
    status: "ok",
    startTime: "2026-01-15T09:30:00.000Z",
    endTime: "2026-01-15T09:30:07.250Z",
    durationMs: 7250,
    spanCount: 5,
    errorCount: 1,
    inputTokens: 412,
    outputTokens: 38,
    costUsd: 0.001806,
    updatedAt: "2026-01-15T09:30:08.000Z",
    replayOf: null,
    ...overrides,
  };
}
