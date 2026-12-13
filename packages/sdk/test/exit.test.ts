import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";

import { createTestTrace } from "./helpers/test-trace";

const SDK_DIR = path.resolve(__dirname, "..");
const CHILD = path.join(__dirname, "fixtures", "exit-child.ts");

interface ChildResult {
  code: number | null;
  stdout: string;
  stderr: string;
  elapsedMs: number;
}

/** Runs the child script with tsx and waits for it to exit on its own. */
function runChild(baseUrl: string, spans: number): Promise<ChildResult> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", CHILD], {
      cwd: SDK_DIR,
      env: { ...process.env, CHILD_BASE_URL: baseUrl, CHILD_SPANS: String(spans), AGENTTRACE_API_KEY: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout, stderr, elapsedMs: Date.now() - started }));
  });
}

async function readSpans(request: IncomingMessage): Promise<number> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks);
  const text = request.headers["content-encoding"] === "gzip" ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
  return (JSON.parse(text) as { spans: unknown[] }).spans.length;
}

test("a process that ends without flush() sends its spans on the way out", async (t) => {
  let received = 0;
  const server = createServer((request, response) => {
    void readSpans(request).then((count) => {
      received += count;
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ accepted: count, duplicates: 0 }));
    });
  });
  server.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(() => server.close());

  const result = await runChild(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 450);

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /result 101025/);
  assert.equal(received, 451);
});

test("with the server down, a process still exits promptly, warning once", async () => {
  // A port that was free a moment ago: connections to it are refused.
  const probe = createServer().listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => probe.once("listening", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  const result = await runChild(`http://127.0.0.1:${port}`, 2000);

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /result 1999000/);
  // Without the exit rule this took one backoff series per 200-span batch: over 20 s.
  assert.ok(result.elapsedMs < 8000, `the process took ${result.elapsedMs} ms to exit`);
  assert.equal(result.stderr.match(/\[agenttrace\]/g)?.length, 1, result.stderr);
});

test("10,000 spans with the server down: the queue stays bounded, drops are counted, one warning, the result is unchanged", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const { at, transport } = createTestTrace({ logger: undefined, maxQueueSize: 1000, maxBatchSize: 100 });
  transport.fallback = new Error("connect ECONNREFUSED 127.0.0.1:4000");

  let maxQueued = 0;
  const result = await at.trace("agent", async () => {
    let sum = 0;
    for (let index = 0; index < 10_000; index += 1) {
      sum += await at.span(`step ${index}`, { kind: "tool" }, async () => index);
      maxQueued = Math.max(maxQueued, at.stats().queuedSpans);
    }
    return sum;
  });

  assert.equal(result, 49_995_000);
  assert.ok(maxQueued <= 1000, `the queue reached ${maxQueued} spans`);
  // 100 spans are in the first request, which waits to retry; 1000 are
  // queued; every span after those pushed out the oldest queued one.
  assert.deepEqual(at.stats(), { queuedSpans: 1000, exportedSpans: 0, droppedSpans: 8901 });
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /oldest/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
});
