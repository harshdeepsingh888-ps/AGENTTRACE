import { Router } from "express";

import { createRunsController, type RunsControllerDeps } from "./runs.controller";

export type RunsRouterDeps = RunsControllerDeps;

export function createRunsRouter(deps: RunsRouterDeps): Router {
  const router = Router();
  const controller = createRunsController(deps);

  router.post("/", controller.createRun);
  router.get("/", controller.listRuns);
  router.get("/:id", controller.getRun);
  router.post("/:id/rerun", controller.rerun);

  return router;
}
