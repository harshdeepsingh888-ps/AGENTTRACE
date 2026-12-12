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
 * A well-formed rerun request that the source run's current state cannot
 * satisfy: it is still in progress, lacks a needed cached output, names a
 * node its graph does not have, and so on. HTTP 409.
 */
export class RerunPreconditionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RerunPreconditionError";
  }
}
