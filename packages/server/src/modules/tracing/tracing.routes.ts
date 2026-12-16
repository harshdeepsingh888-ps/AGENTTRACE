import express, { Router } from "express";

import { requireSupportedEncoding } from "../../middleware/content-encoding";
import { createTracingController, type TracingControllerDeps } from "./tracing.controller";

export interface TracingRouterDeps extends TracingControllerDeps {
  /** Largest accepted POST /v1/spans body, measured after decompression. */
  ingestMaxBodyBytes: number;
}

/** Routes under /v1. The app mounts them behind the API-key middleware. */
export function createTracingRouter(deps: TracingRouterDeps): Router {
  const router = Router();
  const controller = createTracingController(deps);

  // Span batches carry whole LLM prompts and responses, far beyond
  // express.json's 100kb default, so this route gets its own parser and
  // limit. Oversized bodies become a 413 in the error middleware.
  router.post("/spans", requireSupportedEncoding, express.json({ limit: deps.ingestMaxBodyBytes }), controller.ingestSpans);
  router.get("/traces", controller.listTraces);
  router.get("/traces/:traceId", controller.getTrace);
  router.get("/traces/:traceId/spans/:spanId", controller.getSpan);
  router.get("/traces/:traceId/cassette", controller.getCassette);
  router.get("/diff", controller.getDiff);
  router.get("/pricing", controller.getPricing);

  return router;
}
