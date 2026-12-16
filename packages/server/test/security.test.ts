import assert from "node:assert/strict";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";

import { createApp, type V1Deps } from "../src/app";

const unused = async (): Promise<never> => {
  throw new Error("not used by these tests");
};

async function startServer(t: TestContext): Promise<number> {
  const v1: V1Deps = {
    findProjectIdByApiKey: async () => "3f0f4c9e-6f5d-4d7e-9a51-0f4f6f9f2a10",
    ingestSpans: unused,
    listTraces: unused,
    getTraceDetail: unused,
    getTraceOutline: unused,
    getSpan: unused,
    getCassette: unused,
    getDiff: unused,
    ingestMaxBodyBytes: 100_000,
  };
  const server = createApp({ v1 }).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return (server.address() as AddressInfo).port;
}

// body-parser before 2.4.0 (GHSA-27r3-jxmh-p828): the zero bytes end the
// decoder early, and what came later reached it with nobody listening for
// its error. That ended the process; here it would fail the test.
for (const path of ["/v1/spans", "/otlp/v1/traces"]) {
  test(`bytes after a finished gzip body do not crash the server: ${path}`, async (t) => {
    const port = await startServer(t);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const post = request(
        {
          host: "127.0.0.1",
          port,
          path,
          method: "POST",
          headers: { authorization: "Bearer key", "content-type": "application/json", "content-encoding": "gzip" },
        },
        (response) => {
          response.resume();
          // The answer comes before the rest of the body is sent.
          post.end(Buffer.alloc(5000, "A"));
          resolve(response.statusCode);
        },
      );
      post.on("error", reject);
      post.write(Buffer.concat([gzipSync("{}"), Buffer.from([0, 0])]));
    });
    assert.equal(status, path === "/v1/spans" ? 400 : 200);
    await sleep(200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
  });
}

test("every /v1 and /otlp response is no-store, errors included", async (t) => {
  const port = await startServer(t);
  t.mock.method(console, "error", () => undefined);
  const key = { authorization: "Bearer key" };
  const json = { ...key, "content-type": "application/json" };
  const cases: Array<[string, RequestInit, number]> = [
    ["/v1/pricing", { headers: key }, 200],
    ["/otlp/v1/traces", { method: "POST", headers: json, body: "{}" }, 200],
    ["/v1/spans", { method: "POST", headers: json, body: "{" }, 400],
    ["/v1/traces", {}, 401],
    ["/otlp/v1/traces", { method: "POST" }, 401],
    ["/v1/nothing-here", { headers: key }, 404],
    ["/v1/traces", { headers: key }, 500],
  ];
  for (const [path, init, status] of cases) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, init);
    assert.equal(response.status, status, path);
    assert.equal(response.headers.get("cache-control"), "no-store", `${path} ${status}`);
  }
});

test("zstd is a 415 on both endpoints, also where Node could decode it", async (t) => {
  const port = await startServer(t);
  for (const path of ["/v1/spans", "/otlp/v1/traces"]) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { authorization: "Bearer key", "content-type": "application/json", "content-encoding": "zstd" },
      body: "{}",
    });
    assert.equal(response.status, 415, path);
    assert.match(await response.text(), /Unsupported Content-Encoding; use gzip, deflate, br or none/);
  }
});

test("invalid percent-encoding in a path is a 400, and is not logged as a server error", async (t) => {
  const port = await startServer(t);
  const logged = t.mock.method(console, "error", () => undefined);
  for (const path of ["/v1/traces/%", "/v1/traces/%ff/cassette"]) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: "Bearer key" } });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: { code: "BAD_REQUEST", message: "The URL path has invalid percent-encoding" },
    });
  }
  assert.equal(logged.mock.callCount(), 0);
});
