import cors from "cors";
import express, { type Express, type RequestHandler } from "express";

import { errorHandler, notFoundHandler } from "./middleware/error.middleware";
import { createApiKeyAuth, type ApiKeyAuthDeps } from "./modules/auth/auth.middleware";
import { createOtlpRouter } from "./modules/otlp/otlp.routes";
import { createTracingRouter, type TracingRouterDeps } from "./modules/tracing/tracing.routes";
import { createUiRouter, securityHeaders } from "./web/web-ui";

/** Everything under /v1: API-key authentication plus the trace routes. */
export type V1Deps = ApiKeyAuthDeps & TracingRouterDeps;

/** GET /healthz: whether the server can reach its database. */
export interface HealthDeps {
  /** Resolves when the database answers; rejects otherwise. */
  ping(): Promise<void>;
  /** How long to wait for the ping before answering 503. Default 2000 ms. */
  timeoutMs?: number;
}

const DEFAULT_HEALTH_TIMEOUT_MS = 2000;

/** Whether ping resolved within timeoutMs. Never throws. */
async function healthy({ ping, timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS }: HealthDeps): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([ping().then(() => true, () => false), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** Traces hold prompts and outputs: no browser or proxy keeps a copy. */
const noStore: RequestHandler = (_request, response, next) => {
  response.setHeader("Cache-Control", "no-store");
  next();
};

/**
 * Each API is mounted only when its dependencies are given, so a test can
 * build an app with just the routes it exercises. server.ts passes all of
 * them.
 */
export interface AppDeps {
  v1?: V1Deps;
  health?: HealthDeps;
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

  // Liveness: the process answers. Touches nothing else.
  app.get("/health", (_request, response) => {
    response.status(200).json({ status: "ok" });
  });

  // Readiness, for container health checks and load balancers: the
  // database answers too. No authentication, and nothing in the answer
  // but the status: no versions, no error text.
  const health = deps.health;
  if (health !== undefined) {
    app.get("/healthz", async (_request, response) => {
      const ok = await healthy(health);
      response
        .status(ok ? 200 : 503)
        .set("Cache-Control", "no-store")
        .json({ status: ok ? "ok" : "unavailable" });
    });
  }

  if (deps.v1 !== undefined) {
    // Authentication runs before any body is parsed, so an anonymous client
    // cannot make the server read a multi-megabyte body. Each /v1 route
    // parses its own body, with its own size limit.
    const auth = createApiKeyAuth(deps.v1);
    // Before authentication, so that errors carry it too.
    app.use(["/v1", "/otlp"], noStore);
    app.use("/v1", auth, createTracingRouter(deps.v1));
    // OpenTelemetry exporters: the same key, validation, limits and storage.
    app.use("/otlp", createOtlpRouter(auth, deps.v1));
  }

  if (deps.ui !== undefined) {
    // After the API, so an API path never reaches it.
    app.use(createUiRouter(deps.ui.dir));
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
