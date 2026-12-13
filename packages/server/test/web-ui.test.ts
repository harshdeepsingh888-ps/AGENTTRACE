import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { createApp, type AppDeps, type V1Deps } from "../src/app";
import { DEFAULT_INGEST_MAX_BODY_BYTES } from "../src/config/limits";
import { CONTENT_SECURITY_POLICY, findUiDir, isApiPath, wantsHtml } from "../src/web/web-ui";

const INDEX_HTML = '<!doctype html><html><head><script type="module" src="/assets/app-3f2a.js"></script></head><body><div id="root"></div></body></html>';
const HTML = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

/** A temp directory laid out like packages/web/dist, plus a file beside it. */
function makeUiDir(t: TestContext): string {
  const root = mkdtempSync(path.join(tmpdir(), "agenttrace-ui-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "dist");
  mkdirSync(path.join(dir, "assets"), { recursive: true });
  writeFileSync(path.join(dir, "index.html"), INDEX_HTML);
  writeFileSync(path.join(dir, "favicon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
  writeFileSync(path.join(dir, "assets", "app-3f2a.js"), "console.log('ui');");
  writeFileSync(path.join(root, "secret.txt"), "not for the web");
  return dir;
}

/** /v1 that rejects every key: enough to see that /v1 is never the UI. */
const v1Stub: V1Deps = {
  findProjectIdByApiKey: () => Promise.resolve(null),
  ingestSpans: () => Promise.reject(new Error("not used")),
  listTraces: () => Promise.reject(new Error("not used")),
  getTraceDetail: () => Promise.reject(new Error("not used")),
  getTraceOutline: () => Promise.reject(new Error("not used")),
  getSpan: () => Promise.reject(new Error("not used")),
  getCassette: () => Promise.reject(new Error("not used")),
  getDiff: () => Promise.reject(new Error("not used")),
  ingestMaxBodyBytes: DEFAULT_INGEST_MAX_BODY_BYTES,
};

async function start(t: TestContext, deps: AppDeps) {
  const server = createApp(deps).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  return (requestPath: string, init: RequestInit & { accept?: string } = {}) =>
    fetch(`http://127.0.0.1:${port}${requestPath}`, {
      ...init,
      headers: { ...(init.accept === undefined ? {} : { accept: init.accept }) },
    });
}

function assertSecurityHeaders(response: Response) {
  assert.equal(response.headers.get("content-security-policy"), CONTENT_SECURITY_POLICY);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("x-powered-by"), null);
}

test("the policy allows only the server's own origin and no framing", () => {
  assert.match(CONTENT_SECURITY_POLICY, /^default-src 'self'/);
  assert.match(CONTENT_SECURITY_POLICY, /frame-ancestors 'none'/);
  assert.match(CONTENT_SECURITY_POLICY, /connect-src 'self'/);
  assert.doesNotMatch(CONTENT_SECURITY_POLICY, /unsafe-inline|unsafe-eval|data:|\*/);
});

test("pages a browser asks for get index.html, with the security headers", async (t) => {
  const get = await start(t, { v1: v1Stub, ui: { dir: makeUiDir(t) } });

  for (const page of ["/", "/connect", "/traces/4bf92f3577b34da6a3ce929d0e0e4736?span=00f067aa0ba902b7"]) {
    const response = await get(page, { accept: HTML });
    assert.equal(response.status, 200, page);
    assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
    assert.equal(response.headers.get("cache-control"), "no-cache");
    assertSecurityHeaders(response);
    assert.equal(await response.text(), INDEX_HTML);
  }

  const head = await get("/traces/abc", { method: "HEAD", accept: HTML });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("built files are served, hashed assets cached for good", async (t) => {
  const get = await start(t, { ui: { dir: makeUiDir(t) } });

  const script = await get("/assets/app-3f2a.js", { accept: "*/*" });
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type") ?? "", /javascript/);
  assert.equal(script.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assertSecurityHeaders(script);

  const icon = await get("/favicon.svg", { accept: "image/*" });
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get("cache-control"), "no-cache");
});

test("the API is never answered with the UI", async (t) => {
  const get = await start(t, { v1: v1Stub, ui: { dir: makeUiDir(t) } });

  const health = await get("/health", { accept: HTML });
  assert.deepEqual(await health.json(), { status: "ok" });

  for (const apiPath of ["/v1/traces", "/v1/no-such-route", "/v1"]) {
    const response = await get(apiPath, { accept: HTML });
    assert.equal(response.status, 401, apiPath);
    assert.match(response.headers.get("content-type") ?? "", /^application\/json/, apiPath);
  }

  // /runs is not mounted here: still a JSON 404, not the page.
  const runs = await get("/runs/abc", { accept: HTML });
  assert.equal(runs.status, 404);
  assert.match(runs.headers.get("content-type") ?? "", /^application\/json/);
});

test("non-page requests outside the API get the JSON 404", async (t) => {
  const get = await start(t, { ui: { dir: makeUiDir(t) } });

  const cases: Array<[string, RequestInit & { accept?: string }]> = [
    ["/somewhere", { accept: "*/*" }],
    ["/somewhere", {}],
    ["/somewhere", { method: "POST", accept: HTML }],
    ["/assets/missing.js", { accept: "*/*" }],
  ];
  for (const [requestPath, init] of cases) {
    const response = await get(requestPath, init);
    assert.equal(response.status, 404, `${init.method ?? "GET"} ${requestPath}`);
    assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
    assertSecurityHeaders(response);
  }
});

test("files outside the UI directory are not served", async (t) => {
  const get = await start(t, { ui: { dir: makeUiDir(t) } });

  for (const requestPath of ["/../secret.txt", "/%2e%2e/secret.txt", "/assets/..%2f..%2fsecret.txt"]) {
    const response = await get(requestPath, { accept: "*/*" });
    assert.notEqual(await response.text(), "not for the web", requestPath);
  }
});

test("without a UI build, pages get the JSON 404 and the headers still apply", async (t) => {
  const get = await start(t, { v1: v1Stub });
  const response = await get("/", { accept: HTML });
  assert.equal(response.status, 404);
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
  assertSecurityHeaders(response);
});

test("findUiDir reports whether a build is there", (t) => {
  const dir = makeUiDir(t);
  assert.deepEqual(findUiDir(dir), { dir, built: true });
  const empty = path.dirname(dir);
  assert.deepEqual(findUiDir(empty), { dir: empty, built: false });
  assert.match(findUiDir("").dir, /[\\/]web[\\/]dist$/);
});

test("isApiPath matches whole path segments", () => {
  for (const apiPath of ["/v1", "/v1/traces", "/health", "/runs", "/runs/abc"]) {
    assert.equal(isApiPath(apiPath), true, apiPath);
  }
  for (const page of ["/", "/v1x", "/healthy", "/runsheet", "/traces/v1"]) {
    assert.equal(isApiPath(page), false, page);
  }
});

test("wantsHtml needs text/html, not just */*", () => {
  assert.equal(wantsHtml(HTML), true);
  assert.equal(wantsHtml("TEXT/HTML"), true);
  assert.equal(wantsHtml("*/*"), false);
  assert.equal(wantsHtml("application/json"), false);
  assert.equal(wantsHtml(undefined), false);
});
