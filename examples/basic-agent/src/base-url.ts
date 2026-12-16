/** The server's address: REINCARN8_BASE_URL, or where the server listens by default. */
export function serverUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.REINCARN8_BASE_URL?.trim() || "http://127.0.0.1:4000").replace(/\/+$/, "");
}

/**
 * The web UI's address: the server's, but always localhost rather than
 * 127.0.0.1. A browser keeps the viewer's API key for each of those
 * separately, and the README opens it at localhost.
 */
export function viewerUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = new URL(serverUrl(env));
  if (url.hostname === "127.0.0.1") {
    url.hostname = "localhost";
  }
  return url.href.replace(/\/+$/, "");
}
