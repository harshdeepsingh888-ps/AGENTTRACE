/**
 * Error classes that say what kind of failure happened, not which HTTP
 * status to send. Domain modules throw these and stay free of HTTP
 * concerns; error.middleware.ts maps each class to a status code, so the
 * mapping never depends on matching message text.
 */

import type { JsonObject } from "./json";

/**
 * The request is malformed or describes something invalid. HTTP 400.
 * `details` lists individual problems when there can be many at once
 * (every invalid field of every span in a batch), so a client can fix
 * them all in one round trip.
 */
export class ValidationError extends Error {
  readonly details: readonly JsonObject[] | undefined;

  constructor(message: string, details?: readonly JsonObject[]) {
    super(message);
    this.name = "ValidationError";
    this.details = details;
  }
}

/** No credentials, or credentials that do not identify a project. HTTP 401. */
export class UnauthorizedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnauthorizedError";
  }
}

/** The requested resource does not exist. HTTP 404. */
export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

/**
 * A well-formed request that the resource's current state cannot satisfy:
 * a trace still waiting for its root span, say. HTTP 409. `code` says
 * which state, so a client can tell cases apart without reading the
 * message; `details` can list what is in the way.
 */
export class ConflictError extends Error {
  readonly code: string;
  readonly details: readonly JsonObject[] | undefined;

  constructor(code: string, message: string, details?: readonly JsonObject[]) {
    super(message);
    this.name = "ConflictError";
    this.code = code;
    this.details = details;
  }
}
