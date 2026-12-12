import cors from "cors";
import express, { type Express } from "express";

import { errorHandler, notFoundHandler } from "./middleware/error.middleware";
import { createRunsRouter, type RunsRouterDeps } from "./modules/runs/runs.routes";

export interface AppDeps {
  runs: RunsRouterDeps;
}

/**
 * Builds the app from injected dependencies. Nothing imported here touches
 * the database, so tests can build an app without PostgreSQL; server.ts is
 * the one place that wires in the real services.
 */
export function createApp(deps: AppDeps): Express {
  const app = express();

  app.use(cors());
  app.use(express.json());

  app.get("/health", (_request, response) => {
    response.status(200).json({ status: "ok" });
  });

  app.use("/runs", createRunsRouter(deps.runs));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
