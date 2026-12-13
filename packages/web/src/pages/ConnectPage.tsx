import { useId, useState, type FormEvent } from "react";
import { Navigate, useLocation } from "react-router";

import { createApiClient, isApiError, normalizeBaseUrl } from "../api/client";
import { useConnection } from "../connection/ConnectionProvider";

/** Explains a failed connection check in terms of what to fix. */
/**
 * `bundled`: this is the build an AgentTrace server serves, whose
 * Content-Security-Policy allows connections to that server only. Under
 * Vite's dev server a request to another origin needs CORS instead.
 */
export function describeConnectError(
  error: unknown,
  baseUrl: string,
  pageOrigin: string,
  bundled: boolean = import.meta.env.PROD,
): string {
  if (isApiError(error, "unauthorized")) {
    return (
      "The server rejected this API key. Check that you copied all of it, or create a new " +
      'one with npm run keys:create -- --project "my-agent".'
    );
  }
  if (isApiError(error, "network")) {
    const otherOrigin = new URL(baseUrl).origin !== pageOrigin;
    return (
      `Could not reach ${baseUrl}. Check that the server is running and that the URL is right.` +
      (!otherOrigin
        ? ""
        : bundled
          ? ` This viewer is served by ${pageOrigin} and can only connect to that server. ` +
            "To look at another server's traces, open the viewer that server serves."
          : " This page is on another origin, so that server must allow it through CORS.")
    );
  }
  if (isApiError(error, "not_found") || isApiError(error, "invalid_response")) {
    return (
      `${baseUrl} does not look like an AgentTrace server: it has no /v1/traces API. ` +
      "Check the URL; it is the server's address, such as http://localhost:4000."
    );
  }
  if (isApiError(error)) {
    return error.message;
  }
  return "The connection check failed unexpectedly.";
}

interface LocationState {
  from?: unknown;
}

export function ConnectPage() {
  const { connection, connect, notice, lastServerUrl, fetchImpl } = useConnection();
  const location = useLocation();
  const from = (location.state as LocationState | null)?.from;
  const destination = typeof from === "string" && from.startsWith("/") ? from : "/";

  const [serverUrl, setServerUrl] = useState(lastServerUrl ?? window.location.origin);
  const [apiKey, setApiKey] = useState("");
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const urlId = useId();
  const keyId = useId();
  const problemId = useId();

  // Also how a successful check leaves: connect() sets the connection.
  if (connection !== null) {
    return <Navigate to={destination} replace />;
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const baseUrl = normalizeBaseUrl(serverUrl);
    const key = apiKey.trim();
    if (baseUrl === null) {
      setProblem("Enter the server's full address, starting with http:// or https://.");
      return;
    }
    if (key === "") {
      setProblem("Enter an API key.");
      return;
    }

    setChecking(true);
    setProblem(null);
    try {
      await createApiClient({ baseUrl, apiKey: key }, fetchImpl).listTraces({ limit: 1 });
    } catch (error) {
      setProblem(describeConnectError(error, baseUrl, window.location.origin));
      setChecking(false);
      return;
    }
    connect({ baseUrl, apiKey: key });
  }

  return (
    <main className="mx-auto max-w-lg px-4 py-16">
      <h1 className="flex items-center gap-2 text-2xl font-semibold">
        <img src="/favicon.svg" alt="" className="h-7 w-7" />
        Connect to AgentTrace
      </h1>
      <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
        Enter your AgentTrace server and an API key to see your agent&apos;s traces.
      </p>

      {notice && (
        <p
          role="alert"
          className="mt-6 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-100"
        >
          {notice}
        </p>
      )}

      <form onSubmit={onSubmit} className="mt-6 space-y-4" noValidate>
        <div>
          <label htmlFor={urlId} className="block text-sm font-medium">
            Server URL
          </label>
          <input
            id={urlId}
            type="url"
            value={serverUrl}
            onChange={(event) => setServerUrl(event.target.value)}
            autoComplete="url"
            spellCheck={false}
            className="mt-1 w-full rounded-md border border-gray-300 bg-white px-3 py-2 font-mono text-sm dark:border-gray-700 dark:bg-gray-900"
          />
        </div>
        <div>
          <label htmlFor={keyId} className="block text-sm font-medium">
            API key
          </label>
          <input
            id={keyId}
            type="password"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            placeholder="at_..."
            aria-describedby={problem ? problemId : undefined}
            className="mt-1 w-full rounded-md border border-gray-300 bg-white px-3 py-2 font-mono text-sm dark:border-gray-700 dark:bg-gray-900"
          />
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            Create one with <code>npm run keys:create -- --project &quot;my-agent&quot;</code>.
            It is kept in this browser&apos;s local storage until you disconnect.
          </p>
        </div>

        {problem && (
          <p
            id={problemId}
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-100"
          >
            {problem}
          </p>
        )}

        <button
          type="submit"
          disabled={checking}
          className="w-full rounded-md bg-indigo-600 px-4 py-2 font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
        >
          {checking ? "Checking…" : "Connect"}
        </button>
      </form>
    </main>
  );
}
