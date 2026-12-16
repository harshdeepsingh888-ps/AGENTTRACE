import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

// These tests run the package's command, bin/reincarn8.js, which loads the
// built dist/cli.js, as a user would.
const BIN = path.resolve("bin/reincarn8.js");
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const KEY = "at_test_key";

const CASSETTE = {
  format: "reincarn8.cassette",
  version: 1,
  exportedAt: "2026-05-01T09:00:02.000Z",
  trace: {
    traceId: TRACE_ID,
    name: "Weather Agent",
    status: "ok",
    startedAt: "2026-05-01T09:00:00.000Z",
    endedAt: "2026-05-01T09:00:01.500Z",
    durationMs: 1500,
    spanCount: 4,
  },
  spans: [
    { spanId: "a000000000000001", parentSpanId: null, name: "weather-agent", kind: "agent", status: "ok", model: null, usage: { inputTokens: null, outputTokens: null, costUsd: null } },
    { spanId: "a000000000000002", parentSpanId: "a000000000000001", name: "chat", kind: "llm", status: "ok", model: "gpt-4o-mini", usage: { inputTokens: 120, outputTokens: 30, costUsd: null } },
    { spanId: "a000000000000003", parentSpanId: "a000000000000001", name: "get_weather", kind: "tool", status: "error", model: null, usage: { inputTokens: null, outputTokens: null, costUsd: null } },
    { spanId: "a000000000000004", parentSpanId: "a000000000000001", name: "chat", kind: "llm", status: "ok", model: "gpt-4o-mini", usage: { inputTokens: 160, outputTokens: 20, costUsd: null } },
  ],
};

/** What the fake server answers for each trace id. */
const answers = new Map<string, { status: number; body: unknown }>([
  [TRACE_ID, { status: 200, body: CASSETTE }],
  ["0000000000000000000000000000dead", { status: 404, body: { error: { code: "not_found", message: "Trace not found" } } }],
  [
    "00000000000000000000000000000409",
    { status: 409, body: { error: { code: "trace_incomplete", message: "Trace has no root span yet, so it cannot be replayed." } } },
  ],
]);

let server: Server;
let baseUrl: string;
let scratch: string;
const requests: Array<{ url: string; authorization: string | undefined }> = [];

before(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), "reincarn8-cli-"));
  server = createServer((request, response) => {
    requests.push({ url: request.url ?? "", authorization: request.headers.authorization });
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.headers.authorization !== `Bearer ${KEY}`) {
      send(401, { error: { code: "unauthorized", message: "Invalid API key" } });
      return;
    }
    const match = /^\/v1\/traces\/([0-9a-f]+)\/cassette$/.exec(request.url ?? "");
    const answer = match?.[1] === undefined ? undefined : answers.get(match[1]);
    send(answer?.status ?? 404, answer?.body ?? { error: { code: "not_found", message: "Trace not found" } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(scratch, { recursive: true, force: true });
});

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(args: string[], env: Record<string, string | undefined> = {}, cwd = scratch): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd,
      env: { ...process.env, REINCARN8_BASE_URL: baseUrl, REINCARN8_API_KEY: KEY, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("--help and --version exit 0; no command prints the help and exits 2", async () => {
  const help = await run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /reincarn8 pull <traceId> \[-o <file>\]/);
  assert.match(help.stdout, /REINCARN8_BASE_URL   the server \(default http:\/\/127\.0\.0\.1:4000\)/);
  assert.match(help.stdout, /REINCARN8_API_KEY/);

  const version = await run(["--version"]);
  assert.equal(version.code, 0);
  assert.equal(version.stdout.trim(), JSON.parse(readFileSync("package.json", "utf8")).version);

  const none = await run([]);
  assert.equal(none.code, 2);
  assert.match(none.stdout, /Usage:/);
});

test("pull saves the cassette under .reincarn8/cassettes by the root's name and the trace id", async () => {
  const dir = mkdtempSync(path.join(scratch, "pull-"));
  const result = await run(["pull", TRACE_ID.toUpperCase()], {}, dir);
  assert.equal(result.code, 0, result.stderr);
  const file = path.join(dir, ".reincarn8", "cassettes", "weather-agent-4bf92f35.cassette.json");
  assert.match(result.stdout, /Saved trace 4bf92f3577b34da6a3ce929d0e0e4736 \(4 spans\)/);
  const text = readFileSync(file, "utf8");
  assert.deepEqual(JSON.parse(text), CASSETTE);
  assert.ok(text.endsWith("}\n") && !text.includes("\r"), "pretty JSON, LF, a final newline");
  assert.deepEqual(requests.at(-1), { url: `/v1/traces/${TRACE_ID}/cassette`, authorization: `Bearer ${KEY}` });
});

test("pull -o writes where it is told, creating the folders", async () => {
  const file = path.join(scratch, "nested", "dir", "mine.cassette.json");
  const result = await run(["pull", TRACE_ID, "-o", file]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), CASSETTE);
});

test("pull: 401, 404 and 409 fail with exit 1 and say why", async () => {
  const unauthorized = await run(["pull", TRACE_ID], { REINCARN8_API_KEY: "wrong" });
  assert.equal(unauthorized.code, 1);
  assert.match(unauthorized.stderr, /refused the API key \(401\)\. Check REINCARN8_API_KEY/);
  assert.doesNotMatch(unauthorized.stderr, /wrong/, "the key is never printed");

  const missing = await run(["pull", "0000000000000000000000000000dead"]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Trace 0000000000000000000000000000dead was not found \(404\) in this key's project/);

  const conflict = await run(["pull", "00000000000000000000000000000409"]);
  assert.equal(conflict.code, 1);
  assert.match(conflict.stderr, /cannot be downloaded as a cassette \(409 trace_incomplete\): Trace has no root span yet/);
  assert.equal(existsSync(path.join(scratch, ".reincarn8")), false, "nothing is written on failure");
});

test("pull: an unreachable server fails with exit 1", async () => {
  const result = await run(["pull", TRACE_ID], { REINCARN8_BASE_URL: "http://127.0.0.1:9" });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Could not reach the Reincarn8 server at http:\/\/127\.0\.0\.1:9/);
});

test("wrong arguments and a missing key exit 2", async () => {
  for (const [args, message] of [
    [["pull"], /pull takes one trace id/],
    [["pull", "not-a-trace"], /is not a trace id/],
    [["pull", TRACE_ID, "--nope"], /Unknown option '--nope'/],
    [["inspect"], /inspect takes one file/],
    [["frobnicate"], /Unknown command "frobnicate"/],
  ] as const) {
    const result = await run([...args]);
    assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`);
    assert.match(result.stderr, message);
  }
  const noKey = await run(["pull", TRACE_ID], { REINCARN8_API_KEY: "" });
  assert.equal(noKey.code, 2);
  assert.match(noKey.stderr, /REINCARN8_API_KEY is not set/);
});

test("inspect prints the tree: kind, name, status, tokens", async () => {
  const file = path.join(scratch, "inspect.cassette.json");
  writeFileSync(file, JSON.stringify(CASSETTE));
  const result = await run(["inspect", file]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.stdout.trimEnd().split(/\r?\n/), [
    `Trace ${TRACE_ID}  Weather Agent  ok  4 spans  1500 ms`,
    "`- agent  weather-agent  ok",
    "   |- llm  chat (gpt-4o-mini)  ok  120 in / 30 out tokens",
    "   |- tool  get_weather  error",
    "   `- llm  chat (gpt-4o-mini)  ok  160 in / 20 out tokens",
  ]);
});

test("inspect fails with exit 1 on a missing file, bad JSON or another format", async () => {
  const missing = await run(["inspect", path.join(scratch, "nope.json")]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Could not read/);

  const bad = path.join(scratch, "bad.json");
  writeFileSync(bad, "{ nope");
  assert.match((await run(["inspect", bad])).stderr, /is not JSON/);

  const other = path.join(scratch, "other.json");
  writeFileSync(other, JSON.stringify({ format: "something-else" }));
  const otherRun = await run(["inspect", other]);
  assert.equal(otherRun.code, 1);
  assert.match(otherRun.stderr, /not a Reincarn8 cassette/);
});

test("the command's file is committed, so npm links it in a fresh clone", () => {
  const manifest = JSON.parse(readFileSync("package.json", "utf8")) as { bin: Record<string, string>; files: string[] };
  assert.deepEqual(manifest.bin, { reincarn8: "bin/reincarn8.js" });
  assert.ok(manifest.files.includes("bin"));
});

test("before the build, the command says what to run", async () => {
  const bin = path.join(scratch, "unbuilt", "bin");
  mkdirSync(bin, { recursive: true });
  copyFileSync(BIN, path.join(bin, "reincarn8.js"));
  const child = spawn(process.execPath, [path.join(bin, "reincarn8.js"), "--help"]);
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 1);
  assert.match(stderr, /npm run build/);
});
