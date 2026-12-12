import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { createApiClient, type ApiClient, type Connection, type FetchLike } from "../api/client";
import { createQueryClient } from "../api/query-client";
import {
  browserStorage,
  forgetApiKey,
  loadConnection,
  loadServerUrl,
  saveConnection,
  type KeyValueStorage,
} from "./storage";

export const REVOKED_KEY_NOTICE =
  "The server no longer accepts your API key: it may have been revoked. " +
  "Connect again with a valid key.";

interface ConnectionContextValue {
  connection: Connection | null;
  client: ApiClient | null;
  /** The last server URL, to prefill the Connect form. */
  lastServerUrl: string | null;
  /** Why the user was sent back to Connect, if they were. */
  notice: string | null;
  fetchImpl: FetchLike | undefined;
  connect(connection: Connection): void;
  disconnect(notice?: string): void;
}

const ConnectionContext = createContext<ConnectionContextValue | null>(null);

export function useConnection(): ConnectionContextValue {
  const value = useContext(ConnectionContext);
  if (value === null) {
    throw new Error("useConnection must be used inside <AppProviders>");
  }
  return value;
}

/** The API client of the current connection. Only for screens behind RequireConnection. */
export function useApiClient(): ApiClient {
  const { client } = useConnection();
  if (client === null) {
    throw new Error("useApiClient needs a connection");
  }
  return client;
}

interface AppProvidersProps {
  children: ReactNode;
  /** Defaults to localStorage. Tests pass an in-memory one. */
  storage?: KeyValueStorage | null;
  /** Defaults to window.fetch. Tests pass a fake. */
  fetchImpl?: FetchLike;
  queryClient?: QueryClient;
  /** Delay before retrying a failed request. Tests pass 0. */
  retryDelayMs?: number;
}

/**
 * Holds the connection (server URL and API key) and the query cache. Any
 * request answered with 401 disconnects: the key is forgotten, the cache
 * cleared, and RequireConnection sends the user to Connect with a notice.
 */
export function AppProviders({
  children,
  storage = browserStorage(),
  fetchImpl,
  queryClient: givenQueryClient,
  retryDelayMs,
}: AppProvidersProps) {
  const [connection, setConnection] = useState(() => loadConnection(storage));
  const [lastServerUrl, setLastServerUrl] = useState(() => loadServerUrl(storage));
  const [notice, setNotice] = useState<string | null>(null);

  const onUnauthorized = useRef<() => void>(() => {});
  const [queryClient] = useState(
    () => givenQueryClient ?? createQueryClient(() => onUnauthorized.current(), retryDelayMs),
  );

  const disconnect = useCallback(
    (message?: string) => {
      forgetApiKey(storage);
      setConnection(null);
      setNotice(message ?? null);
      queryClient.cancelQueries();
      queryClient.clear();
    },
    [storage, queryClient],
  );

  const connect = useCallback(
    (next: Connection) => {
      saveConnection(storage, next);
      queryClient.clear();
      setConnection(next);
      setLastServerUrl(next.baseUrl);
      setNotice(null);
    },
    [storage, queryClient],
  );

  useLayoutEffect(() => {
    onUnauthorized.current = () => disconnect(REVOKED_KEY_NOTICE);
  }, [disconnect]);

  const client = useMemo(
    () => (connection === null ? null : createApiClient(connection, fetchImpl)),
    [connection, fetchImpl],
  );

  const value = useMemo<ConnectionContextValue>(
    () => ({ connection, client, lastServerUrl, notice, fetchImpl, connect, disconnect }),
    [connection, client, lastServerUrl, notice, fetchImpl, connect, disconnect],
  );

  return (
    <ConnectionContext value={value}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </ConnectionContext>
  );
}
