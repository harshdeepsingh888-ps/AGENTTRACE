import cors from "cors";
import express, { type Express } from "express";

import { errorHandler, notFoundHandler } from "./middleware/error.middleware";
import { createApiKeyAuth, type ApiKeyAuthDeps } from "./modules/auth/auth.middleware";
import { createRunsRouter, type RunsRouterDeps } from "./modules/runs/runs.routes";
import { createTracingRouter, type TracingRouterDeps } from "./modules/tracing/tracing.routes";
import { createUiRouter, securityHeaders } from "./web/web-ui";

/** Everything under /v1: API-key authentication plus the trace routes. */
export type V1Deps = ApiKeyAuthDeps & TracingRouterDeps;

/**
 * Each API is mounted only when its dependencies are given, so a test can
 * build an app with just the routes it exercises. server.ts passes all of
 * them.
 */
export interface AppDeps {
  runs?: RunsRouterDeps;
  v1?: V1Deps;
  /** The built web UI (packages/web/dist), served at /. */
  ui?: { dir: string };
}

/**
 * Builds the app from injected dependencies. Nothing imported here touches
 * the database, so tests can build an app without PostgreSQL; server.ts is
 * the one place that wires in the real services.
 */
export function createApp(deps: AppDeps): Express {
  const app = express();

  app.disable("x-powered-by");
  app.use(securityHeaders);
  app.use(cors());

  app.get("/health", (_request, response) => {
    response.status(200).json({ status: "ok" });
  });

  if (deps.v1 !== undefined) {
    // Authentication runs before any body is parsed, so an anonymous client
    // cannot make the server read a multi-megabyte body. Each /v1 route
    // parses its own body, with its own size limit.
    app.use("/v1", createApiKeyAuth(deps.v1), createTracingRouter(deps.v1));
  }

  if (deps.runs !== undefined) {
    // Legacy API, unauthenticated; removed in roadmap Phase 4.
    app.use("/runs", express.json(), createRunsRouter(deps.runs));
  }

  if (deps.ui !== undefined) {
    // After the API, so an API path never reaches it.
    app.use(createUiRouter(deps.ui.dir));
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
