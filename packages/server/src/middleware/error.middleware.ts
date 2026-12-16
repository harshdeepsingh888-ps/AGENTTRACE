import type { ErrorRequestHandler, RequestHandler } from "express";

import { ConflictError, NotFoundError, UnauthorizedError, ValidationError } from "../shared/errors";
import type { JsonObject } from "../shared/json";

export interface ErrorDescription {
  status: number;
  code: string;
  message: string;
  details?: readonly JsonObject[];
}

const INTERNAL_ERROR: ErrorDescription = {
  status: 500,
  code: "INTERNAL_ERROR",
  message: "Internal server error",
};

/**
 * body-parser tags its errors with a `type`. Matching on it rather than on
 * SyntaxError avoids treating an unrelated SyntaxError thrown by our own
 * code as the client's fault.
 */
function hasBodyParserType(error: unknown, type: string): boolean {
  return typeof error === "object" && error !== null && "type" in error && error.type === type;
}

/**
 * A body that does not decompress as its Content-Encoding says: corrupt, or
 * cut short. body-parser passes zlib's own error on with a 400 status and,
 * unlike its other errors, no `type`.
 */
function isDecompressionError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "status" in error &&
    error.status === 400 &&
    "code" in error &&
    typeof error.code === "string" &&
    !("type" in error)
  );
}

function describeTooLargeBody(error: unknown): string {
  const limit =
    typeof error === "object" && error !== null && "limit" in error ? error.limit : undefined;

  return typeof limit === "number"
    ? `Request body exceeds the ${limit}-byte limit`
    : "Request body is too large";
}

/** Errors that are the client's to fix. Their messages are safe to return. */
function describeClientError(error: unknown): ErrorDescription | null {
  if (error instanceof ValidationError) {
    return { status: 400, code: "VALIDATION_ERROR", message: error.message, details: error.details };
  }

  if (error instanceof UnauthorizedError) {
    return { status: 401, code: "UNAUTHORIZED", message: error.message };
  }

  if (error instanceof NotFoundError) {
    return { status: 404, code: "NOT_FOUND", message: error.message };
  }

  if (error instanceof ConflictError) {
    return { status: 409, code: error.code, message: error.message, details: error.details };
  }

  if (hasBodyParserType(error, "entity.parse.failed")) {
    return { status: 400, code: "MALFORMED_JSON", message: "Request body is not valid JSON" };
  }

  if (hasBodyParserType(error, "entity.too.large")) {
    return { status: 413, code: "PAYLOAD_TOO_LARGE", message: describeTooLargeBody(error) };
  }

  // Fixed messages rather than body-parser's, which echo request headers.
  if (hasBodyParserType(error, "encoding.unsupported")) {
    return {
      status: 415,
      code: "UNSUPPORTED_MEDIA_TYPE",
      message: "Unsupported Content-Encoding; use gzip, deflate, br or none",
    };
  }

  if (hasBodyParserType(error, "charset.unsupported")) {
    return {
      status: 415,
      code: "UNSUPPORTED_MEDIA_TYPE",
      message: "Unsupported charset; send the JSON body as UTF-8",
    };
  }

  if (
    hasBodyParserType(error, "request.size.invalid") ||
    hasBodyParserType(error, "request.aborted")
  ) {
    return { status: 400, code: "BAD_REQUEST", message: "Request body could not be read" };
  }

  // Express's error for a path such as /v1/traces/%ff.
  if (error instanceof URIError && "status" in error && error.status === 400) {
    return { status: 400, code: "BAD_REQUEST", message: "The URL path has invalid percent-encoding" };
  }

  if (isDecompressionError(error)) {
    return { status: 400, code: "BAD_REQUEST", message: "Request body could not be decompressed" };
  }

  return null;
}

/**
 * Turns every error that reaches Express into
 * `{ error: { code, message, details? } }`. Anything not recognized as a
 * client error becomes a generic 500: its message and stack may hold
 * internals (SQL, file paths, connection strings), so they are logged and
 * never sent.
 */
/** The status and body fields for an error; logs the ones that are not the client's. */
export function describeError(error: unknown): ErrorDescription {
  const clientError = describeClientError(error);
  if (clientError === null) {
    console.error("Unhandled request error", error);
  }
  return clientError ?? INTERNAL_ERROR;
}

export const errorHandler: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) {
    // Too late to send a JSON error; Express's default handler closes the
    // connection instead.
    next(error);
    return;
  }

  const { status, code, message, details } = describeError(error);

  if (status === 401) {
    // RFC 6750: tells clients which authentication scheme to retry with.
    response.set("WWW-Authenticate", 'Bearer realm="reincarn8"');
  }

  response
    .status(status)
    .json({ error: details === undefined ? { code, message } : { code, message, details } });
};

/** Unknown routes get the same JSON error shape instead of Express's HTML page. */
export const notFoundHandler: RequestHandler = (request, response) => {
  response.status(404).json({
    error: { code: "NOT_FOUND", message: `No route for ${request.method} ${request.path}` },
  });
};
