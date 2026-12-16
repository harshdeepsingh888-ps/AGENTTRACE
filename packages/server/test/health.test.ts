import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";

import { createApp, type AppDeps } from "../src/app";

async function get(deps: AppDeps, urlPath: string): Promise<{ status: number; body: unknown; cacheControl: string | null }> {
  const server = createApp(deps).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}${urlPath}`);
    return { status: response.status, body: await response.json(), cacheControl: response.headers.get("cache-control") };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("GET /healthz is 200 when the database answers, with no key and nothing but the status", async () => {
  const result = await get({ health: { ping: async () => undefined } }, "/healthz");
  assert.deepEqual(result, { status: 200, body: { status: "ok" }, cacheControl: "no-store" });
});

test("GET /healthz is 503 when the ping fails, without the error's text", async () => {
  const result = await get(
    { health: { ping: async () => Promise.reject(new Error("password authentication failed for user postgres")) } },
    "/healthz",
  );
  assert.deepEqual(result, { status: 503, body: { status: "unavailable" }, cacheControl: "no-store" });
});

test("GET /healthz is 503 when the ping does not answer in time", async () => {
  const started = Date.now();
  const result = await get({ health: { ping: () => new Promise<void>(() => undefined), timeoutMs: 50 } }, "/healthz");
  assert.equal(result.status, 503);
  assert.ok(Date.now() - started < 2000);
});

test("a port already in use stops the server with one line, not \"listening\"", async (t) => {
  const other = createServer().listen(0);
  await new Promise<void>((resolve) => other.once("listening", resolve));
  t.after(() => other.close());
  const { port } = other.address() as AddressInfo;
  const child = spawn(process.execPath, ["--import", "tsx", path.join("src", "server.ts")], {
    env: {
      ...process.env,
      MIGRATE_ON_START: "",
      DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:9/reincarn8",
      PORT: String(port),
      // Its timer would keep the process alive if it were started.
      REINCARN8_RETENTION_DAYS: "30",
    },
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  assert.equal(code, 1, output);
  assert.match(output, new RegExp(`Reincarn8 did not start: port ${port} is already in use\\.`));
  assert.doesNotMatch(output, /listening/);
});

test("MIGRATE_ON_START=1: when the migrations fail, the server does not start", async () => {
  const child = spawn(process.execPath, ["--import", "tsx", path.join("src", "server.ts")], {
    env: {
      ...process.env,
      MIGRATE_ON_START: "1",
      // Nothing listens on port 9: the migrations cannot connect.
      DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:9/reincarn8",
      PORT: "4999",
    },
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  assert.equal(code, 1, output);
  assert.match(output, /MIGRATE_ON_START: the migrations failed, so the server does not start/);
  assert.doesNotMatch(output, /listening/);
});
