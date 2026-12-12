import type { Request, RequestHandler } from "express";

import { UnauthorizedError } from "../../shared/errors";
import type { ProjectId } from "../tracing/types";
import { parseBearerToken } from "./api-keys";

declare global {
  // Declaration merging is the typed way to attach request-scoped data in
  // Express; the alternative, response.locals, is typed as `any`.
  namespace Express {
    interface Request {
      /** Set by the API-key middleware on every authenticated request. */
      projectId?: ProjectId;
    }
  }
}

export interface ApiKeyAuthDeps {
  findProjectIdByApiKey: (key: string) => Promise<ProjectId | null>;
}

/**
 * Authenticates every request it guards with `Authorization: Bearer <key>`
 * and attaches the key's project. Unknown and revoked keys get the same
 * 401 and message, so a response never reveals that a key once existed.
 */
export function createApiKeyAuth(deps: ApiKeyAuthDeps): RequestHandler {
  return async (request, _response, next) => {
    const key = parseBearerToken(request.get("authorization"));
    if (key === null) {
      throw new UnauthorizedError('Missing API key: send "Authorization: Bearer <api key>"');
    }

    const projectId = await deps.findProjectIdByApiKey(key);
    if (projectId === null) {
      throw new UnauthorizedError("Invalid or revoked API key");
    }

    request.projectId = projectId;
    next();
  };
}

/**
 * The authenticated project. Throws (a 500) if a route was mounted without
 * the auth middleware: a wiring bug, which must never silently fall back
 * to some default project.
 */
export function requireProjectId(request: Pick<Request, "projectId">): ProjectId {
  if (request.projectId === undefined) {
    throw new Error("No authenticated project: route is missing the API-key middleware");
  }

  return request.projectId;
}
