import { existsSync } from "node:fs";
import path from "node:path";

import express, { type RequestHandler, type Router } from "express";

/**
 * The trace viewer is a static build (packages/web/dist) that talks only to
 * this server, so its policy allows its own origin and nothing else:
 *
 * - script-src and style-src 'self': the build has no inline scripts or
 *   styles (React sets element styles through the CSSOM, which CSP allows),
 *   so markup injected through a payload could not run code.
 * - connect-src 'self': even injected code could not send the API key to
 *   another host.
 * - img-src 'self': no data: URIs (the build inlines no assets) and no
 *   images from payload URLs.
 * - frame-ancestors 'none' with X-Frame-Options for older browsers: no
 *   clickjacking.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * Sent with every response, API included: they cost nothing on JSON and
 * keep a browser from sniffing a payload into HTML or leaking the URL.
 */
export const securityHeaders: RequestHandler = (_request, response, next) => {
  response.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Frame-Options", "DENY");
  next();
};

/** Paths that belong to the API: never answered with the UI. */
const API_PREFIXES = ["/v1", "/otlp", "/health", "/healthz", "/runs"];

export function isApiPath(requestPath: string): boolean {
  return API_PREFIXES.some((prefix) => requestPath === prefix || requestPath.startsWith(`${prefix}/`));
}

/**
 * Whether the client asked for a page. `req.accepts("html")` would also
 * match `*\/*`, which curl and fetch send, so an API typo would get HTML.
 */
export function wantsHtml(acceptHeader: string | undefined): boolean {
  return acceptHeader !== undefined && acceptHeader.toLowerCase().includes("text/html");
}

/** The default build location, from src/web or dist/web alike. */
export function defaultUiDir(): string {
  return path.resolve(__dirname, "..", "..", "..", "web", "dist");
}

/** The UI directory to serve, or null when there is no build in it. */
export function findUiDir(configured: string | undefined = process.env.AGENTTRACE_UI_DIR): {
  dir: string;
  built: boolean;
} {
  const dir = configured !== undefined && configured !== "" ? path.resolve(configured) : defaultUiDir();
  return { dir, built: existsSync(path.join(dir, "index.html")) };
}

/**
 * Serves the built UI: its files, and index.html for any other page a
 * browser asks for (GET or HEAD outside the API, with an Accept header
 * that names text/html), so /traces/... links work on reload.
 */
export function createUiRouter(uiDir: string): Router {
  const router = express.Router();
  const indexFile = path.join(uiDir, "index.html");

  router.use(
    express.static(uiDir, {
      index: false,
      redirect: false,
      setHeaders(response, filePath) {
        // Vite puts a content hash in every file name under assets/.
        const hashed = path.relative(uiDir, filePath).split(path.sep)[0] === "assets";
        response.setHeader("Cache-Control", hashed ? "public, max-age=31536000, immutable" : "no-cache");
      },
    }),
  );

  router.use((request, response, next) => {
    if (
      (request.method !== "GET" && request.method !== "HEAD") ||
      isApiPath(request.path) ||
      !wantsHtml(request.headers.accept)
    ) {
      next();
      return;
    }
    response.setHeader("Cache-Control", "no-cache");
    response.sendFile(indexFile, (error) => {
      if (error !== undefined && !response.headersSent) {
        next(error);
      }
    });
  });

  return router;
}
