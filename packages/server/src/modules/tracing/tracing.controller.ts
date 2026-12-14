import type { Request, Response } from "express";

import { ValidationError } from "../../shared/errors";
import { parseListLimit } from "../../shared/validation";
import { requireProjectId } from "../auth/auth.middleware";
import { BUILT_IN_PRICES } from "../pricing/price-table";
import type { PricingInfo } from "../pricing/pricing.config";
import { decodeCursor, traceFilterKey } from "./cursor";
import type { DiffResult } from "./tracing.service";
import { isSpanId, isTraceId, validateSpanBatch } from "./span-validation";
import {
  SpanNotFoundError,
  TraceNotFoundError,
  type Cassette,
  type IngestResult,
  type IngestSpan,
  type ProjectId,
  type SpanDetail,
  type SpanId,
  type SpanStatus,
  type TraceCursor,
  type TraceDetail,
  type TraceFilter,
  type TraceId,
  type TraceListQuery,
  type TraceOutline,
  type TracePage,
} from "./types";

export interface TracingControllerDeps {
  ingestSpans: (projectId: ProjectId, spans: readonly IngestSpan[]) => Promise<IngestResult>;
  listTraces: (projectId: ProjectId, query: TraceListQuery) => Promise<TracePage>;
  getTraceDetail: (projectId: ProjectId, traceId: TraceId) => Promise<TraceDetail | null>;
  getTraceOutline: (projectId: ProjectId, traceId: TraceId) => Promise<TraceOutline | null>;
  getSpan: (projectId: ProjectId, traceId: TraceId, spanId: SpanId) => Promise<SpanDetail | null>;
  getCassette: (projectId: ProjectId, traceId: TraceId) => Promise<Cassette | null>;
  getDiff: (projectId: ProjectId, baseTraceId: TraceId, headTraceId: TraceId) => Promise<DiffResult>;
  /**
   * How the server estimates costs, for GET /v1/pricing. Absent: no
   * estimation (an app built for a test without it).
   */
  pricing?: PricingInfo;
}

interface TraceParams {
  traceId: string;
}

interface SpanParams {
  traceId: string;
  spanId: string;
}

/** Longest accepted `?q=`, in UTF-16 code units, after trimming. */
export const MAX_NAME_QUERY_LENGTH = 200;

/** `?status=`: ok or error. Absent or empty means any status. */
function parseStatusParam(value: unknown): SpanStatus | null {
  if (value === undefined || value === "") {
    return null;
  }
  if (value === "ok" || value === "error") {
    return value;
  }
  throw new ValidationError('status must be "ok" or "error"');
}

/**
 * `?q=`: text the trace name must contain, ignoring case. Surrounding
 * whitespace is ignored, and absent or blank means no filter.
 */
function parseNameQueryParam(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== "string") {
    throw new ValidationError("q must be given at most once");
  }

  const text = value.trim();
  if (text === "") {
    return null;
  }
  if (text.length > MAX_NAME_QUERY_LENGTH) {
    throw new ValidationError(`q must be at most ${MAX_NAME_QUERY_LENGTH} characters`);
  }
  // PostgreSQL cannot hold U+0000 in text, so no name contains it; a query
  // with one would fail in the database instead of matching nothing.
  if (text.includes("\u0000")) {
    throw new ValidationError("q must not contain a NUL character");
  }
  return text;
}

/** `?replayOf=`: a trace id. Absent or empty means no filter. */
function parseReplayOfParam(value: unknown): TraceId | null {
  if (value === undefined || value === "") {
    return null;
  }
  if (typeof value !== "string" || !isTraceId(value)) {
    throw new ValidationError("replayOf must be a trace ID: 32 lowercase hex characters");
  }
  return value;
}

/** `?base=` / `?head=` of GET /v1/diff: a trace id, required. */
function parseDiffTraceParam(value: unknown, name: "base" | "head"): TraceId {
  if (typeof value !== "string" || !isTraceId(value)) {
    throw new ValidationError(`${name} must be a trace ID: 32 lowercase hex characters`);
  }
  return value;
}

/** `?payloads=`: true (the default) or false. */
function parsePayloadsParam(value: unknown): boolean {
  if (value === undefined || value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  throw new ValidationError('payloads must be "true" or "false"');
}

/**
 * `?cursor=` from a previous page's nextCursor. Absent or empty means the
 * first page. Anything else that does not decode is a 400: silently
 * restarting from the first page would make a client loop forever. So is a
 * cursor from a list with a different filter, whose position would skip
 * or repeat traces here.
 */
function parseCursorParam(value: unknown, filter: TraceFilter): TraceCursor | null {
  if (value === undefined || value === "") {
    return null;
  }

  const cursor = typeof value === "string" ? decodeCursor(value) : null;
  if (cursor === null) {
    throw new ValidationError(
      "cursor is invalid: pass back the nextCursor of a previous response unchanged",
    );
  }
  if (cursor.filterKey !== traceFilterKey(filter)) {
    throw new ValidationError(
      "cursor belongs to a list with a different status or q (or replayOf): send the same filters as the " +
        "request that returned it, or start again without a cursor",
    );
  }

  return cursor.position;
}

// Express 5 forwards a rejected promise from an async handler to the error
// middleware, so these handlers just throw.
export function createTracingController(deps: TracingControllerDeps) {
  return {
    /**
     * POST /v1/spans. All-or-nothing: if any span is invalid, nothing is
     * stored and every problem is reported. Retrying a batch is safe.
     */
    async ingestSpans(request: Request, response: Response): Promise<void> {
      const projectId = requireProjectId(request);

      const batch = validateSpanBatch(request.body);
      if (!batch.ok) {
        throw new ValidationError(batch.message, batch.issues.length > 0 ? batch.issues : undefined);
      }

      response.status(200).json(await deps.ingestSpans(projectId, batch.spans));
    },

    /** GET /v1/traces?limit=&cursor=&status=&q=&replayOf=. Newest first, keyset-paginated. */
    async listTraces(request: Request, response: Response): Promise<void> {
      const projectId = requireProjectId(request);
      const limit = parseListLimit(request.query.limit);
      const filter: TraceFilter = {
        status: parseStatusParam(request.query.status),
        nameContains: parseNameQueryParam(request.query.q),
        replayOf: parseReplayOfParam(request.query.replayOf),
      };
      const after = parseCursorParam(request.query.cursor, filter);

      response.status(200).json(await deps.listTraces(projectId, { limit, after, filter }));
    },

    /**
     * GET /v1/traces/:traceId?payloads=. A malformed id and another
     * project's trace get the same 404 as a missing one, so the API never
     * confirms that a trace exists outside the caller's project.
     */
    async getTrace(request: Request<TraceParams>, response: Response): Promise<void> {
      const projectId = requireProjectId(request);
      const { traceId } = request.params;
      const payloads = parsePayloadsParam(request.query.payloads);

      let detail: TraceDetail | TraceOutline | null = null;
      if (isTraceId(traceId)) {
        detail = payloads
          ? await deps.getTraceDetail(projectId, traceId)
          : await deps.getTraceOutline(projectId, traceId);
      }
      if (detail === null) {
        throw new TraceNotFoundError(traceId);
      }

      response.status(200).json(detail);
    },

    /**
     * GET /v1/traces/:traceId/cassette: the trace in the form the SDK
     * replays from. 404 as for getTrace; 409 trace_incomplete or
     * not_replayable when it cannot be replayed.
     */
    async getCassette(request: Request<TraceParams>, response: Response): Promise<void> {
      const projectId = requireProjectId(request);
      const { traceId } = request.params;

      const cassette = isTraceId(traceId) ? await deps.getCassette(projectId, traceId) : null;
      if (cassette === null) {
        throw new TraceNotFoundError(traceId);
      }

      response.status(200).json(cassette);
    },

    /**
     * GET /v1/diff?base=&head=: head compared with base, span by span. A
     * trace this project does not have, another project's included, is a
     * 404 naming it.
     */
    /**
     * GET /v1/pricing: whether costs are estimated, and the date of the
     * prices used, which the UI shows next to an estimated cost.
     */
    getPricing(_request: Request, response: Response): void {
      const pricing: PricingInfo = deps.pricing ?? {
        estimating: false,
        tableDate: BUILT_IN_PRICES.tableDate,
        overridesTableDate: null,
      };
      response.status(200).set("Cache-Control", "no-cache").json(pricing);
    },

    async getDiff(request: Request, response: Response): Promise<void> {
      const projectId = requireProjectId(request);
      const base = parseDiffTraceParam(request.query.base, "base");
      const head = parseDiffTraceParam(request.query.head, "head");

      const result = await deps.getDiff(projectId, base, head);
      if (!result.ok) {
        throw new TraceNotFoundError(result.missingTraceId);
      }

      response.status(200).json(result.diff);
    },

    /**
     * GET /v1/traces/:traceId/spans/:spanId. Malformed ids, a missing span
     * and another project's span all get the same 404.
     */
    async getSpan(request: Request<SpanParams>, response: Response): Promise<void> {
      const projectId = requireProjectId(request);
      const { traceId, spanId } = request.params;

      const span =
        isTraceId(traceId) && isSpanId(spanId)
          ? await deps.getSpan(projectId, traceId, spanId)
          : null;
      if (span === null) {
        throw new SpanNotFoundError(spanId);
      }

      response.status(200).json({ span });
    },
  };
}
