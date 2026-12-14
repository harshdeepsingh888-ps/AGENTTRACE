import type {
  ListTracesParams,
  PricingInfo,
  SpanDetail,
  TraceDiff,
  TraceOutline,
  TracePage,
} from "./types";

/**
 * What went wrong, in the terms a screen needs to explain it:
 * - unauthorized: the key was rejected (HTTP 401), for example revoked;
 * - not_found: HTTP 404;
 * - network: no HTTP response at all (server down, wrong host, CORS);
 * - http: any other non-2xx status;
 * - invalid_response: a 2xx that is not the JSON this API returns, which
 *   usually means the URL points at something other than AgentTrace.
 */
export type ApiErrorKind = "unauthorized" | "not_found" | "network" | "http" | "invalid_response";

/**
 * Messages are built from the status and the server's own error message
 * only. They never contain the API key, the request or its headers.
 */
export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status: number | null;

  constructor(kind: ApiErrorKind, message: string, status: number | null = null) {
    super(message);
    this.name = "ApiError";
    this.kind = kind;
    this.status = status;
  }
}

export function isApiError(error: unknown, kind?: ApiErrorKind): error is ApiError {
  return error instanceof ApiError && (kind === undefined || error.kind === kind);
}

export interface Connection {
  /** Origin plus optional path prefix, without a trailing slash. */
  baseUrl: string;
  apiKey: string;
}

export interface ApiClient {
  readonly baseUrl: string;
  listTraces(params: ListTracesParams, signal?: AbortSignal): Promise<TracePage>;
  getTraceOutline(traceId: string, signal?: AbortSignal): Promise<TraceOutline>;
  getSpan(traceId: string, spanId: string, signal?: AbortSignal): Promise<SpanDetail>;
  getDiff(baseTraceId: string, headTraceId: string, signal?: AbortSignal): Promise<TraceDiff>;
  getPricing(signal?: AbortSignal): Promise<PricingInfo>;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/**
 * An http(s) URL without query or fragment, with trailing slashes removed,
 * or null if `input` is not one.
 */
export function normalizeBaseUrl(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.search || url.hash) {
    return null;
  }
  if (url.username || url.password) {
    return null;
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

const MAX_SERVER_MESSAGE_LENGTH = 300;

/** The `error.message` of the API's error body, if the body is one. */
function serverMessage(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("error" in body)) {
    return null;
  }
  const error = (body as { error: unknown }).error;
  if (typeof error !== "object" || error === null || !("message" in error)) {
    return null;
  }
  const message = (error as { message: unknown }).message;
  return typeof message === "string" ? message.slice(0, MAX_SERVER_MESSAGE_LENGTH) : null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTracePage(value: unknown): value is TracePage {
  return (
    isObject(value) &&
    Array.isArray(value.traces) &&
    (value.nextCursor === null || typeof value.nextCursor === "string")
  );
}

function isTraceOutline(value: unknown): value is TraceOutline {
  return (
    isObject(value) &&
    isObject(value.trace) &&
    Array.isArray(value.spans) &&
    Array.isArray(value.orphans)
  );
}

function isTraceDiff(value: unknown): value is TraceDiff {
  return (
    isObject(value) &&
    (value.relation === "replay" || value.relation === "unrelated") &&
    isObject(value.base) &&
    isObject(value.head) &&
    isObject(value.summary) &&
    Array.isArray(value.rows)
  );
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function isPricingInfo(value: unknown): value is PricingInfo {
  return (
    isObject(value) &&
    typeof value.estimating === "boolean" &&
    typeof value.tableDate === "string" &&
    DATE.test(value.tableDate) &&
    (value.overridesTableDate === null ||
      (typeof value.overridesTableDate === "string" && DATE.test(value.overridesTableDate)))
  );
}

function hasSpan(value: unknown): value is { span: SpanDetail } {
  return isObject(value) && isObject(value.span) && typeof value.span.spanId === "string";
}

export function createApiClient(
  connection: Connection,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): ApiClient {
  const { baseUrl, apiKey } = connection;

  async function getJson(path: string, signal: AbortSignal | undefined): Promise<unknown> {
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method: "GET",
        // The key travels in this header only: never in the URL, where it
        // would end up in logs and history.
        headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal,
      });
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      throw new ApiError("network", `Could not reach the AgentTrace server at ${baseUrl}.`);
    }

    let body: unknown = null;
    let parsed = false;
    try {
      body = await response.json();
      parsed = true;
    } catch {
      // Not JSON; handled below.
    }

    const message = serverMessage(body);
    if (response.status === 401) {
      throw new ApiError("unauthorized", "The server rejected the API key.", 401);
    }
    if (response.status === 404) {
      throw new ApiError("not_found", message ?? "Not found.", 404);
    }
    if (!response.ok) {
      throw new ApiError(
        "http",
        `The server answered HTTP ${response.status}${message ? `: ${message}` : "."}`,
        response.status,
      );
    }
    if (!parsed) {
      throw new ApiError(
        "invalid_response",
        `The server at ${baseUrl} did not answer with JSON. Is this an AgentTrace server?`,
        response.status,
      );
    }
    return body;
  }

  function invalid(): ApiError {
    return new ApiError(
      "invalid_response",
      `The server at ${baseUrl} did not answer like an AgentTrace server.`,
    );
  }

  return {
    baseUrl,

    async listTraces({ limit, cursor, status, q, replayOf }, signal) {
      const query = new URLSearchParams();
      if (limit !== undefined) query.set("limit", String(limit));
      if (cursor) query.set("cursor", cursor);
      if (status) query.set("status", status);
      if (q && q.trim() !== "") query.set("q", q.trim());
      if (replayOf) query.set("replayOf", replayOf);
      const search = query.toString();

      const body = await getJson(`/v1/traces${search ? `?${search}` : ""}`, signal);
      if (!isTracePage(body)) {
        throw invalid();
      }
      return body;
    },

    async getTraceOutline(traceId, signal) {
      const body = await getJson(
        `/v1/traces/${encodeURIComponent(traceId)}?payloads=false`,
        signal,
      );
      if (!isTraceOutline(body)) {
        throw invalid();
      }
      return body;
    },

    async getSpan(traceId, spanId, signal) {
      const body = await getJson(
        `/v1/traces/${encodeURIComponent(traceId)}/spans/${encodeURIComponent(spanId)}`,
        signal,
      );
      if (!hasSpan(body)) {
        throw invalid();
      }
      return body.span;
    },

    async getDiff(baseTraceId, headTraceId, signal) {
      const query = new URLSearchParams({ base: baseTraceId, head: headTraceId });
      const body = await getJson(`/v1/diff?${query.toString()}`, signal);
      if (!isTraceDiff(body)) {
        throw invalid();
      }
      return body;
    },

    async getPricing(signal) {
      const body = await getJson("/v1/pricing", signal);
      if (!isPricingInfo(body)) {
        throw invalid();
      }
      return body;
    },
  };
}
