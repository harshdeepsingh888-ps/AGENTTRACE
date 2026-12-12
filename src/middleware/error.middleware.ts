import type { ErrorRequestHandler, RequestHandler } from "express";

import { NotFoundError, RerunPreconditionError, ValidationError } from "../shared/errors";

interface ErrorDescription {
  status: number;
  code: string;
  message: string;
}

const INTERNAL_ERROR: ErrorDescription = {
  status: 500,
  code: "INTERNAL_ERROR",
  message: "Internal server error",
};

/**
 * express.json() reports an unparseable body with this `type` (set by
 * body-parser). Matching on it rather than on SyntaxError avoids treating
 * an unrelated SyntaxError thrown by our own code as the client's fault.
 */
function isMalformedJsonBody(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "type" in error &&
    error.type === "entity.parse.failed"
  );
}

/** Errors that are the client's to fix. Their messages are safe to return. */
function describeClientError(error: unknown): ErrorDescription | null {
  if (error instanceof ValidationError) {
    return { status: 400, code: "VALIDATION_ERROR", message: error.message };
  }

  if (error instanceof NotFoundError) {
    return { status: 404, code: "NOT_FOUND", message: error.message };
  }

  if (error instanceof RerunPreconditionError) {
    return { status: 409, code: "RERUN_PRECONDITION_FAILED", message: error.message };
  }

  if (isMalformedJsonBody(error)) {
    return { status: 400, code: "MALFORMED_JSON", message: "Request body is not valid JSON" };
  }

  return null;
}

/**
 * Turns every error that reaches Express into `{ error: { code, message } }`.
 * Anything not recognized as a client error becomes a generic 500: its
 * message and stack may hold internals (SQL, file paths, connection
 * strings), so they are logged and never sent.
 */
export const errorHandler: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) {
    // Too late to send a JSON error; Express's default handler closes the
    // connection instead.
    next(error);
    return;
  }

  const clientError = describeClientError(error);
  if (clientError === null) {
    console.error("Unhandled request error", error);
  }

  const { status, code, message } = clientError ?? INTERNAL_ERROR;
  response.status(status).json({ error: { code, message } });
};

/** Unknown routes get the same JSON error shape instead of Express's HTML page. */
export const notFoundHandler: RequestHandler = (request, response) => {
  response.status(404).json({
    error: { code: "NOT_FOUND", message: `No route for ${request.method} ${request.path}` },
  });
};
