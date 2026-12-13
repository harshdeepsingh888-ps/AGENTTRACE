import { QueryCache, QueryClient } from "@tanstack/react-query";

import { isApiError } from "./client";

/**
 * Retries only failures that might pass on a second try (no response, or a
 * 5xx), once. A 401, 404 or a non-AgentTrace answer will not change.
 */
function shouldRetry(failureCount: number, error: unknown): boolean {
  if (failureCount >= 1 || !isApiError(error)) {
    return false;
  }
  return error.kind === "network" || (error.kind === "http" && (error.status ?? 0) >= 500);
}

export function createQueryClient(
  onUnauthorized: () => void,
  /** Delay before the one retry. Tests pass 0. */
  retryDelayMs = 1000,
): QueryClient {
  return new QueryClient({
    queryCache: new QueryCache({
      onError(error) {
        if (isApiError(error, "unauthorized")) {
          onUnauthorized();
        }
      },
    }),
    defaultOptions: {
      queries: {
        retry: shouldRetry,
        retryDelay: retryDelayMs,
        refetchOnWindowFocus: false,
        staleTime: 10_000,
      },
    },
  });
}
