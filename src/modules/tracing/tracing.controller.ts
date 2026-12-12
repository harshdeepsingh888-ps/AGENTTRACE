import type { Request, Response } from "express";

import { ValidationError } from "../../shared/errors";
import { requireProjectId } from "../auth/auth.middleware";
import { validateSpanBatch } from "./span-validation";
import type { IngestResult, IngestSpan, ProjectId } from "./types";

export interface TracingControllerDeps {
  ingestSpans: (projectId: ProjectId, spans: readonly IngestSpan[]) => Promise<IngestResult>;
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
  };
}
