#!/usr/bin/env node
// The self-hosted stack, end to end: builds and starts
// docker-compose.full.yml, checks /healthz, creates an API key with
// `npm run keys:create` inside the container, ingests examples/trace.json,
// reads the trace back, revokes the key, then removes the stack and its volume.
//
//   node scripts/self-host-smoke.mjs          (REINCARN8_PORT picks the host port, default 4000)
//   node scripts/self-host-smoke.mjs --keep   (leave the stack running)
//
// The API key is never printed.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COMPOSE = ["compose", "-f", path.join(ROOT, "docker-compose.full.yml")];
const BASE_URL = `http://127.0.0.1:${process.env.REINCARN8_PORT || "4000"}`;
const keep = process.argv.includes("--keep");

function docker(args, { quiet = false } = {}) {
  return execFileSync("docker", [...COMPOSE, ...args], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", quiet ? "pipe" : "inherit"] });
}

async function http(urlPath, init) {
  const response = await fetch(`${BASE_URL}${urlPath}`, init);
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

let failed = false;
try {
  console.log("- docker compose up --build --wait");
  docker(["up", "-d", "--build", "--wait"]);

  const health = await http("/healthz");
  expect(health.status === 200 && health.body?.status === "ok", `/healthz answered ${health.status} ${JSON.stringify(health.body)}`);
  console.log("- /healthz: 200 ok");

  const uid = docker(["exec", "-T", "server", "id", "-u"], { quiet: true }).trim();
  expect(/^\d+$/.test(uid) && uid !== "0", `the server runs as root (uid ${uid})`);
  console.log(`- the server runs as uid ${uid}, not root`);

  const created = docker(["exec", "-T", "server", "npm", "run", "--silent", "keys:create", "--", "--project", "smoke"], { quiet: true });
  const lines = created.split(/\r?\n/).map((line) => line.trim());
  const key = lines[lines.findIndex((line) => line.startsWith("API key")) + 1 + 1] ?? "";
  expect(/^\S{20,}$/.test(key), "keys:create printed no key");
  console.log("- keys:create: created a key for project smoke");
  const auth = { authorization: `Bearer ${key}` };

  const trace = JSON.parse(readFileSync(path.join(ROOT, "examples", "trace.json"), "utf8"));
  const ingested = await http("/v1/spans", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(trace) });
  expect(ingested.status >= 200 && ingested.status < 300, `ingest answered ${ingested.status} ${JSON.stringify(ingested.body)}`);
  console.log(`- POST /v1/spans: ${ingested.status} ${JSON.stringify(ingested.body)}`);

  const traceId = trace.spans[0].traceId;
  const read = await http(`/v1/traces/${traceId}`, { headers: auth });
  expect(read.status === 200, `GET /v1/traces/${traceId} answered ${read.status}`);
  const stored = JSON.stringify(read.body);
  for (const span of trace.spans) {
    expect(stored.includes(span.spanId), `span ${span.spanId} is missing from the trace read back`);
  }
  console.log(`- GET /v1/traces/${traceId}: 200, all ${trace.spans.length} spans`);

  const ui = await fetch(`${BASE_URL}/`, { headers: { accept: "text/html" } });
  expect(ui.status === 200 && (await ui.text()).includes("<div id=\"root\">"), `the web UI answered ${ui.status}`);
  console.log("- GET /: the web UI");
  docker(["exec", "-T", "server", "npm", "run", "--silent", "keys:revoke", "--", "--prefix", key.slice(0, 11)], { quiet: true });
  const revoked = await http("/v1/traces", { headers: auth });
  expect(revoked.status === 401, `after keys:revoke the key got ${revoked.status}`);
  console.log("- keys:revoke: the key now gets a 401");
  console.log("self-host smoke test OK");
} catch (error) {
  failed = true;
  console.error(`self-host smoke test FAILED: ${error instanceof Error ? error.message : String(error)}`);
  try {
    console.error(docker(["logs", "--no-color", "server"], { quiet: true }));
  } catch {
    // No logs to show.
  }
} finally {
  if (!keep) {
    docker(["down", "-v"], { quiet: true });
  }
}
process.exitCode = failed ? 1 : 0;
