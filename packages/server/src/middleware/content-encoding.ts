import type { RequestHandler } from "express";

const SUPPORTED = new Set(["identity", "gzip", "deflate", "br"]);

/**
 * Refuses any other Content-Encoding before the body is read. body-parser
 * also takes zstd where Node has it, so what the server accepts would
 * depend on the Node version. The error is body-parser's own, which the
 * error middleware answers with a 415.
 */
export const requireSupportedEncoding: RequestHandler = (request, _response, next) => {
  const encoding = (request.get("content-encoding") ?? "identity").toLowerCase();
  if (SUPPORTED.has(encoding)) {
    next();
    return;
  }
  next(Object.assign(new Error("unsupported Content-Encoding"), { type: "encoding.unsupported" }));
};
