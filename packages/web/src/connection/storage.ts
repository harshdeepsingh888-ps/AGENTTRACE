import type { Connection } from "../api/client";

/**
 * The API key is kept in localStorage so a reload does not ask for it
 * again. Anything running in this page could read it, which is why the
 * UI renders every payload as text (no HTML from agent data, ever) and the
 * server sends a strict Content-Security-Policy. Disconnect removes it.
 *
 * Storage access can throw (privacy modes, disabled storage); the UI then
 * still works for the session, it just does not remember the key.
 */
export const SERVER_URL_STORAGE_KEY = "agenttrace.serverUrl";
export const API_KEY_STORAGE_KEY = "agenttrace.apiKey";

export type KeyValueStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function browserStorage(): KeyValueStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function read(storage: KeyValueStorage | null, key: string): string | null {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function loadConnection(storage: KeyValueStorage | null): Connection | null {
  const baseUrl = read(storage, SERVER_URL_STORAGE_KEY);
  const apiKey = read(storage, API_KEY_STORAGE_KEY);
  return baseUrl && apiKey ? { baseUrl, apiKey } : null;
}

/** The last server URL used, kept after a disconnect to fill in the form. */
export function loadServerUrl(storage: KeyValueStorage | null): string | null {
  return read(storage, SERVER_URL_STORAGE_KEY);
}

export function saveConnection(storage: KeyValueStorage | null, connection: Connection): void {
  try {
    storage?.setItem(SERVER_URL_STORAGE_KEY, connection.baseUrl);
    storage?.setItem(API_KEY_STORAGE_KEY, connection.apiKey);
  } catch {
    // Not remembered; see above.
  }
}

/** Removes the key; the server URL stays to prefill the Connect form. */
export function forgetApiKey(storage: KeyValueStorage | null): void {
  try {
    storage?.removeItem(API_KEY_STORAGE_KEY);
  } catch {
    // Nothing to remove.
  }
}
