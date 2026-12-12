import type { Request, Response } from "express";

import { ValidationError } from "../../shared/errors";
import { parseListLimit } from "../../shared/validation";
import { requireProjectId } from "../auth/auth.middleware";
import { decodeCursor } from "./cursor";
import { isTraceId, validateSpanBatch } from "./span-validation";
import {
  TraceNotFoundError,
  type IngestResult,
  type IngestSpan,
  type ProjectId,
  type TraceCursor,
  type TraceDetail,
  type TraceId,
  type TracePage,
} from "./types";

export interface TracingControllerDeps {
  ingestSpans: (projectId: ProjectId, spans: readonly IngestSpan[]) => Promise<IngestResult>;
  listTraces: (
    projectId: ProjectId,
    limit: number,
    after: TraceCursor | null,
  ) => Promise<TracePage>;
  getTraceDetail: (projectId: ProjectId, traceId: TraceId) => Promise<TraceDetail | null>;
}

interface TraceParams {
  traceId: string;
}

/**
 * `?cursor=` from a previous page's nextCursor. Absent or empty means the
 * first page. Anything else that does not decode is a 400: silently
 * restarting from the first page would make a client loop forever.
 */
function parseCursorParam(value: unknown): TraceCursor | null {
  if (value === undefined || value === "") {
    return null;
  }

  const cursor = typeof value === "string" ? decodeCursor(value) : null;
  if (cursor === null) {
    throw new ValidationError(
      "cursor is invalid: pass back the nextCursor of a previous response unchanged",
    );
  }

  return cursor;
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

    /** GET /v1/traces?limit=&cursor=. Newest first, keyset-paginated. */
    async listTraces(request: Request, response: Response): Promise<void> {
      const projectId = requireProjectId(request);
      const limit = parseListLimit(request.query.limit);
      const after = parseCursorParam(request.query.cursor);

      response.status(200).json(await deps.listTraces(projectId, limit, after));
    },

    /**
     * GET /v1/traces/:traceId. A malformed id and another project's trace
     * get the same 404 as a missing one, so the API never confirms that a
     * trace exists outside the caller's project.
     */
    async getTrace(request: Request<TraceParams>, response: Response): Promise<void> {
      const projectId = requireProjectId(request);
      const { traceId } = request.params;

      const detail = isTraceId(traceId) ? await deps.getTraceDetail(projectId, traceId) : null;
      if (detail === null) {
        throw new TraceNotFoundError(traceId);
      }

      response.status(200).json(detail);
    },
  };
}
