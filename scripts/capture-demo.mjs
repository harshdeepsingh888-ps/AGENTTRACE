#!/usr/bin/env node
// Regenerates the README's visuals: docs/screenshots/trace-list.png (1440
// wide at 2×, cut just below the list), trace-detail.png and diff.png
// (1440×900 at 2×) and demo.gif (1200×750, list → trace → failed span →
// diff → first divergence).
//
//   npm run demo:capture
//       Starts a throwaway PostgreSQL in Docker (container
//       agenttrace-demo-capture), and removes it at the end.
//   npm run demo:capture -- --database-url <url>
//       Uses that database instead. It is refused if it already holds
//       traces, unless --force is given; nothing in it is dropped.
//   npm run demo:capture -- --out <dir>
//       Writes the files to <dir> instead, with the GIF's frames as PNGs
//       (frames/) and demo.frames.json (a hash of each), to compare two
//       captures:
//       node scripts/capture-demo/compare.mjs <dir1> <dir2>
//   npm run demo:capture -- --no-gif
//       The three screenshots only.
//   AGENTTRACE_CAPTURE_CHROMIUM=/path/to/chrome npm run demo:capture
//       Uses that Chromium or Chrome instead of the one Playwright installed,
//       for a machine where Playwright's own build is missing (on Linux it
//       may look for a headless shell that is not installed). Compare only
//       captures made with the same browser.
//
// The stack runs from source: the web UI is built, the server starts with
// tsx on a free port, and examples/basic-agent records three runs and one
// replay of its failed get_weather call. Everything that would change
// between captures is fixed:
// - the agent's runs: scripts/capture-demo/freeze.mjs fixes each run's
//   start time, times its spans by the agent's sleeps instead of real time,
//   and seeds its trace and span IDs;
// - the browser: a fixed clock, the UTC time zone, the en-US locale, light
//   mode, no animations or caret, and the quickstart's address
//   (http://localhost:4000) in the header whatever port the server got.
//
// The server, the browser and the container are stopped even when a step
// fails. The API key is never printed.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { encodeGif } from "./capture-demo/gif.mjs";
import { decodePng } from "./capture-demo/png.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_DIR = path.join(ROOT, "packages", "server");
const WEB_DIR = path.join(ROOT, "packages", "web");
const EXAMPLE_DIR = path.join(ROOT, "examples", "basic-agent");
const FREEZE = pathToFileURL(path.join(ROOT, "scripts", "capture-demo", "freeze.mjs")).href;
const DEFAULT_OUT = path.join(ROOT, "docs", "screenshots");

// pg and Playwright come from the packages that depend on them.
const pg = createRequire(path.join(SERVER_DIR, "package.json"))("pg");
const { chromium } = createRequire(path.join(WEB_DIR, "package.json"))("@playwright/test");

const CONTAINER = "agenttrace-demo-capture";
const POSTGRES_IMAGE = "postgres:16-alpine";
/** A browser to launch instead of Playwright's own Chromium. */
const CHROMIUM_ENV = "AGENTTRACE_CAPTURE_CHROMIUM";

/** The recorded runs start 2 minutes apart from here; the replay after them. */
const CLOCK_BASE = Date.parse("2026-05-01T09:00:00.000Z");
const MINUTE = 60_000;
const RUNS = 3;
const REPLAY_AT = CLOCK_BASE + 7 * MINUTE;
/** The browser's "now": the list then reads 8, 10 and 12 min ago. */
const BROWSER_NOW = CLOCK_BASE + 12 * MINUTE;

const STILL = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 };
/** The space left below the list in trace-list.png: the page's bottom padding (py-4). */
const LIST_BOTTOM_PADDING = 16;
const GIF = { viewport: { width: 1200, height: 750 }, deviceScaleFactor: 1 };
/** About 10 frames a second while the cursor moves. */
const FRAME_MS = 100;

// ---------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------

function parseArgs(argv) {
  const options = { databaseUrl: process.env.CAPTURE_DATABASE_URL?.trim() || undefined, force: false, out: undefined, gif: true };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--force") {
      options.force = true;
    } else if (arg === "--no-gif") {
      options.gif = false;
    } else if (arg === "--database-url" || arg === "--out") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${arg} needs a value`);
      }
      options[arg === "--out" ? "out" : "databaseUrl"] = value;
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "usage: node scripts/capture-demo.mjs [--database-url <url>] [--force] [--out <dir>] [--no-gif]",
          "",
          `Set ${CHROMIUM_ENV} to a Chromium or Chrome executable to use it instead of`,
          "the browser Playwright installed.",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

/** Playwright's launch options: AGENTTRACE_CAPTURE_CHROMIUM as executablePath, when it is set. */
function launchOptions() {
  const executablePath = process.env[CHROMIUM_ENV]?.trim();
  if (!executablePath) {
    return {};
  }
  if (!existsSync(executablePath)) {
    throw new Error(`${CHROMIUM_ENV} is ${executablePath}, which does not exist.`);
  }
  return { executablePath };
}

// ---------------------------------------------------------------------
// Cleanup: whatever this script started, stopped on success, failure or Ctrl+C
// ---------------------------------------------------------------------

const cleanups = [];
let cleanedUp = false;

function cleanUp() {
  if (cleanedUp) return;
  cleanedUp = true;
  for (const cleanup of cleanups.reverse()) {
    try {
      cleanup();
    } catch (error) {
      console.error(`Cleanup: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    console.error(`\n${signal}: stopping what the capture started`);
    cleanUp();
    process.exit(130);
  });
}

// ---------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------

function step(message) {
  console.log(`- ${message}`);
}

function docker(args) {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A throwaway PostgreSQL in Docker: its URL. The container is removed at the end. */
async function startPostgres() {
  try {
    docker(["version", "--format", "{{.Server.Version}}"]);
  } catch {
    throw new Error("Docker is not running. Start it, or pass --database-url with an empty database.");
  }
  if (docker(["ps", "-a", "--filter", `name=^/${CONTAINER}$`, "--format", "{{.Names}}"]) !== "") {
    throw new Error(
      `A container named ${CONTAINER} already exists, perhaps from a capture that was killed. ` +
        `Remove it with: docker rm -f ${CONTAINER}`,
    );
  }
  const password = randomBytes(12).toString("hex");
  docker([
    "run", "-d", "--rm", "--name", CONTAINER,
    "-e", `POSTGRES_PASSWORD=${password}`, "-e", "POSTGRES_DB=agenttrace_demo",
    "-p", "127.0.0.1::5432", POSTGRES_IMAGE,
  ]);
  cleanups.push(() => {
    docker(["stop", CONTAINER]);
    step(`removed the container ${CONTAINER}`);
  });
  const port = /:(\d+)\s*$/m.exec(docker(["port", CONTAINER, "5432/tcp"]))?.[1];
  if (port === undefined) {
    throw new Error("Could not read the container's port");
  }
  const url = `postgres://postgres:${password}@127.0.0.1:${port}/agenttrace_demo`;
  // TCP answers only once initdb is over and the final server is up.
  const deadline = Date.now() + 60_000;
  for (;;) {
    const client = new pg.Client({ connectionString: url });
    try {
      await client.connect();
      await client.query("SELECT 1");
      await client.end();
      return url;
    } catch (error) {
      await client.end().catch(() => {});
      if (Date.now() > deadline) {
        throw new Error(`PostgreSQL did not start: ${error instanceof Error ? error.message : String(error)}`);
      }
      await sleep(500);
    }
  }
}

/** Refuses a database that already holds traces, unless --force. */
async function checkEmpty(url, force) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const table = await client.query("SELECT to_regclass('public.traces') IS NOT NULL AS present");
    if (!table.rows[0].present) {
      return;
    }
    const rows = await client.query("SELECT EXISTS (SELECT 1 FROM traces) AS any");
    if (rows.rows[0].any && !force) {
      throw new Error(
        "That database already holds traces. Use an empty one, or pass --force " +
          "(the capture then adds a project of its own and leaves the rest alone).",
      );
    }
  } finally {
    await client.end();
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Runs a TypeScript file with tsx in-process, so there is no wrapper to leave behind. */
function runTs(cwd, file, args, env, preload = []) {
  const imports = [...preload, "tsx"].flatMap((specifier) => ["--import", specifier]);
  return spawnSync(process.execPath, [...imports, file, ...args], { cwd, env, encoding: "utf8" });
}

function check(what, result) {
  if (result.status !== 0) {
    // stderr only: stdout of create-key holds the key.
    throw new Error(`${what} failed (exit ${result.status}):\n${result.stderr || result.error?.message || ""}`);
  }
  return result.stdout;
}

async function startServer(env, port) {
  let output = "";
  const server = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: SERVER_DIR,
    env: { ...env, PORT: String(port), AGENTTRACE_UI_DIR: path.join(WEB_DIR, "dist") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (chunk) => (output += chunk.toString()));
  server.stderr.on("data", (chunk) => (output += chunk.toString()));
  cleanups.push(() => {
    if (server.exitCode === null) {
      server.kill();
      step("stopped the server");
    }
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) break;
    try {
      if ((await fetch(`${baseUrl}/health`)).ok) {
        return { baseUrl, output: () => output };
      }
    } catch {
      // Not listening yet.
    }
    await sleep(200);
  }
  throw new Error(`The server did not start:\n${output}`);
}

/** One recorded run of the example agent, frozen at `startMs`: its trace ID. */
function recordRun(env, startMs, seed) {
  const frozen = { ...env, CAPTURE_CLOCK_START: new Date(startMs).toISOString(), CAPTURE_SEED: seed };
  const stdout = check("Running the example agent", runTs(EXAMPLE_DIR, "src/main.ts", [], frozen, [FREEZE]));
  const traceId = /Trace ID: ([0-9a-f]{32}) \(5 spans sent, 0 dropped\)/.exec(stdout)?.[1];
  if (traceId === undefined) {
    throw new Error(`The example agent did not report 5 spans sent:\n${stdout}`);
  }
  return traceId;
}

/** Replays `traceId` from its failed get_weather call: the replay's ID and the diff's path. */
function recordReplay(env, traceId, seed) {
  const frozen = { ...env, CAPTURE_CLOCK_START: new Date(REPLAY_AT).toISOString(), CAPTURE_SEED: seed };
  const stdout = check("Replaying the example agent", runTs(EXAMPLE_DIR, "src/replay.ts", [traceId], frozen, [FREEZE]));
  const replayId = /Replay trace ID: ([0-9a-f]{32}) \(4 spans sent, 0 dropped\)/.exec(stdout)?.[1];
  const diffUrl = /^\s*(https?:\/\/\S+\/diff\?base=[0-9a-f]{32}&head=[0-9a-f]{32})\s*$/m.exec(stdout)?.[1];
  if (replayId === undefined || diffUrl === undefined || !stdout.includes("served from recording")) {
    throw new Error(`The replay did not report a replay of 4 spans, one served, and a diff link:\n${stdout}`);
  }
  const { pathname, search } = new URL(diffUrl);
  return { replayId, diffPath: `${pathname}${search}` };
}

// ---------------------------------------------------------------------
// The browser
// ---------------------------------------------------------------------

/**
 * The address the browser shows: the quickstart's. Its requests go to the
 * server on its free port, so the header reads the same on every capture.
 */
const SHOWN_ORIGIN = "http://localhost:4000";

/**
 * Motion is stilled by reduced motion and by the screenshots' own options
 * (animations finished, caret hidden), not by a stylesheet of ours: the
 * server's CSP (style-src 'self') would block one, and it stays on.
 */
async function newContext(browser, size, serverUrl, apiKey) {
  const context = await browser.newContext({
    ...size,
    baseURL: SHOWN_ORIGIN,
    locale: "en-US",
    timezoneId: "UTC",
    colorScheme: "light",
    reducedMotion: "reduce",
  });
  await context.route(`${SHOWN_ORIGIN}/**`, async (route) => {
    const { pathname, search } = new URL(route.request().url());
    const response = await route.fetch({ url: `${serverUrl}${pathname}${search}` });
    await route.fulfill({ response });
  });
  await context.clock.setFixedTime(new Date(BROWSER_NOW));
  // Connected from the start: the Connect page, and the key, never show.
  await context.addInitScript(
    ({ origin, key }) => {
      window.localStorage.setItem("agenttrace.serverUrl", origin);
      window.localStorage.setItem("agenttrace.apiKey", key);
    },
    { origin: SHOWN_ORIGIN, key: apiKey },
  );
  return context;
}

async function settle(page) {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // Two frames, so the last layout is painted.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)))));
}

async function waitForCount(locator, count) {
  const deadline = Date.now() + 15_000;
  while ((await locator.count()) !== count) {
    if (Date.now() > deadline) {
      throw new Error(`Expected ${count} of ${locator}, found ${await locator.count()}`);
    }
    await sleep(100);
  }
}

async function stillShot(page) {
  await settle(page);
  return page.screenshot({ animations: "disabled", caret: "hide" });
}

/**
 * The trace list fills its frame: the full width, cut as far below the
 * "all shown" line as the page's own padding, instead of a mostly empty
 * 900 px.
 */
async function listShot(page) {
  await settle(page);
  const box = await page.getByText(/^\d+ traces?, all shown$/).boundingBox();
  if (box === null) throw new Error('The trace list shows no "all shown" line');
  const height = Math.ceil(box.y + box.height + LIST_BOTTOM_PADDING);
  return page.screenshot({
    animations: "disabled",
    caret: "hide",
    clip: { x: 0, y: 0, width: STILL.viewport.width, height },
  });
}

async function openListPage(page, rows) {
  await page.goto("/");
  await waitForCount(page.getByRole("table").getByRole("row"), rows + 1);
}

async function selectFailedWeather(page) {
  const tree = page.getByRole("tree", { name: "Spans" });
  await waitForCount(tree.getByRole("treeitem"), 5);
  return tree.getByRole("treeitem", { name: /^get_weather, tool, failed/ });
}

async function waitForFailure(page) {
  const panel = page.getByRole("region", { name: "Selected span" });
  await panel.getByText("WeatherTimeoutError", { exact: true }).waitFor();
  // The payloads load after the span.
  await panel.getByText('"Oslo"').waitFor();
}

async function waitForDivergence(page) {
  const divergence = page
    .getByRole("tree", { name: "Aligned spans" })
    .getByRole("treeitem", { name: /^get_weather, tool, changed: .*first divergence/ });
  const deadline = Date.now() + 15_000;
  while ((await divergence.getAttribute("aria-selected")) !== "true") {
    if (Date.now() > deadline) throw new Error("The first divergence was not selected");
    await sleep(100);
  }
  const panel = page.getByRole("region", { name: "Selected span pair" });
  await panel.getByText("Differs in: status, error").waitFor();
  // Both payloads fetched and compared.
  await panel.getByText("Identical in both runs.").waitFor();
  await panel.getByRole("table", { name: "Output" }).waitFor();
}

// ---------------------------------------------------------------------
// The GIF: a drawn cursor, moved and clicked frame by frame
// ---------------------------------------------------------------------

const CURSOR_ID = "capture-demo-cursor";

/** Drawn by the capture into the page, outside the app's root: the app does not know it. */
function installCursor({ id }) {
  const draw = () => {
    if (document.getElementById(id) !== null || document.body === null) return;
    const cursor = document.createElement("div");
    cursor.id = id;
    cursor.setAttribute("aria-hidden", "true");
    // Styled through the CSSOM: the server's CSP (style-src 'self') drops
    // style="" attributes written as markup.
    cursor.style.cssText =
      "position:fixed;left:0;top:0;width:24px;height:24px;z-index:2147483647;pointer-events:none;transform:translate(-3px,-2px);";
    const ring = document.createElement("span");
    ring.dataset.ring = "";
    ring.style.cssText =
      "position:absolute;left:-13px;top:-14px;width:32px;height:32px;box-sizing:border-box;border-radius:50%;" +
      "background:rgba(37,99,235,0.28);border:2px solid rgba(37,99,235,0.75);display:none;";
    const svgNs = "http://www.w3.org/2000/svg";
    const arrow = document.createElementNS(svgNs, "svg");
    for (const [name, value] of [["width", "24"], ["height", "24"], ["viewBox", "0 0 24 24"]]) arrow.setAttribute(name, value);
    arrow.style.cssText = "position:absolute;left:0;top:0;";
    const path = document.createElementNS(svgNs, "path");
    for (const [name, value] of [
      ["d", "M3 2 L3 19 L7.5 14.8 L10.6 21.6 L13.6 20.3 L10.6 13.6 L16.8 13.6 Z"],
      ["fill", "#111827"],
      ["stroke", "#ffffff"],
      ["stroke-width", "1.5"],
      ["stroke-linejoin", "round"],
    ]) {
      path.setAttribute(name, value);
    }
    arrow.append(path);
    cursor.append(ring, arrow);
    document.body.append(cursor);
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", draw);
  } else {
    draw();
  }
}

function createRecorder(page) {
  const frames = [];
  let cursor = { x: 980, y: 560 };

  async function placeCursor(ring) {
    await page.evaluate(
      ({ id, x, y, ring }) => {
        const element = document.getElementById(id);
        if (element === null) return;
        element.style.left = `${x}px`;
        element.style.top = `${y}px`;
        element.querySelector("[data-ring]").style.display = ring ? "block" : "none";
      },
      { id: CURSOR_ID, x: cursor.x, y: cursor.y, ring },
    );
  }

  async function frame(delay, ring = false) {
    await page.evaluate(installCursor, { id: CURSOR_ID });
    await placeCursor(ring);
    await settle(page);
    frames.push({ png: await page.screenshot({ animations: "disabled", caret: "hide" }), delay });
  }

  /** Eases the cursor to the middle of `locator`, a frame every FRAME_MS, then clicks it. */
  async function click(locator, steps = 6) {
    await locator.scrollIntoViewIfNeeded();
    const box = await locator.boundingBox();
    if (box === null) throw new Error(`Not visible: ${locator}`);
    const from = cursor;
    const to = { x: Math.round(box.x + Math.min(box.width / 2, 40)), y: Math.round(box.y + box.height / 2) };
    for (let index = 1; index <= steps; index += 1) {
      const t = index / steps;
      const eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      cursor = { x: Math.round(from.x + (to.x - from.x) * eased), y: Math.round(from.y + (to.y - from.y) * eased) };
      await frame(FRAME_MS);
    }
    await frame(FRAME_MS * 2, true);
    await locator.click();
  }

  return { frames, frame, click };
}

async function recordGif(page, { sourceId }) {
  const recorder = createRecorder(page);

  await openListPage(page, RUNS + 1);
  await recorder.frame(1500);

  await recorder.click(page.locator(`a[href="/traces/${sourceId}"]`));
  const failed = await selectFailedWeather(page);
  await recorder.frame(900);

  await recorder.click(failed);
  await waitForFailure(page);
  await recorder.frame(1800);

  await recorder.click(page.getByRole("button", { name: "Replays (1)" }));
  const compare = page.getByRole("list", { name: "Replays of this trace" }).getByRole("link", { name: "Compare" });
  await compare.waitFor();
  await recorder.frame(500);

  await recorder.click(compare);
  await page.getByRole("heading", { level: 1, name: "Compare traces" }).waitFor();
  await recorder.frame(1300);

  await recorder.click(page.getByRole("button", { name: "Jump to first divergence" }));
  await waitForDivergence(page);
  await recorder.frame(2800);

  return recorder.frames;
}

// ---------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------

async function main() {
  const options = parseArgs(process.argv.slice(2));
  // Checked before anything starts.
  const launch = launchOptions();
  const out = options.out === undefined ? DEFAULT_OUT : path.resolve(options.out);
  // Fixed IDs, unless the database may already hold an earlier capture's.
  const salt = options.force ? randomBytes(8).toString("hex") : "agenttrace-demo";

  let databaseUrl = options.databaseUrl;
  if (databaseUrl === undefined) {
    step(`starting PostgreSQL (${POSTGRES_IMAGE}) in the container ${CONTAINER}`);
    databaseUrl = await startPostgres();
  } else {
    step("using the database from --database-url");
  }
  await checkEmpty(databaseUrl, options.force);

  const env = { ...process.env, DATABASE_URL: databaseUrl };
  delete env.AGENTTRACE_API_KEY;
  delete env.AGENTTRACE_BASE_URL;

  step("building the web UI");
  check(
    "Building the UI",
    spawnSync(process.execPath, [path.join(ROOT, "node_modules", "vite", "bin", "vite.js"), "build"], { cwd: WEB_DIR, env, encoding: "utf8" }),
  );
  step("migrating the database");
  check("Migrating", runTs(SERVER_DIR, "src/config/migrate.ts", [], env));
  const project = options.force ? `demo-${salt}` : "demo";
  const created = check("Creating an API key", runTs(SERVER_DIR, "src/scripts/create-key.ts", ["--project", project], env));
  const apiKey = /^\s*(at_[A-Za-z0-9_-]{20,})\s*$/m.exec(created)?.[1];
  if (apiKey === undefined) throw new Error("create-key printed no key");

  const server = await startServer(env, await freePort());
  step(`server on ${server.baseUrl}`);
  const agentEnv = { ...env, AGENTTRACE_API_KEY: apiKey, AGENTTRACE_BASE_URL: server.baseUrl };

  const runIds = [];
  for (let run = 0; run < RUNS; run += 1) {
    runIds.push(recordRun(agentEnv, CLOCK_BASE + run * 2 * MINUTE, `${salt}:run-${run}`));
  }
  const sourceId = runIds.at(-1);
  step(`recorded ${RUNS} runs of examples/basic-agent; the last is ${sourceId}`);

  if (launch.executablePath !== undefined) {
    step(`using the browser from ${CHROMIUM_ENV}: ${launch.executablePath}`);
  }
  const browser = await chromium.launch(launch);
  cleanups.push(() => {
    // Chromium ends with this process; close() is the polite way when there is time.
    void browser.close();
  });
  const outputs = {};

  const stills = await newContext(browser, STILL, server.baseUrl, apiKey);
  const page = await stills.newPage();
  await openListPage(page, RUNS);
  outputs["trace-list.png"] = await listShot(page);
  step("trace-list.png: the three runs");

  await page.goto(`/traces/${sourceId}`);
  await (await selectFailedWeather(page)).click();
  await waitForFailure(page);
  outputs["trace-detail.png"] = await stillShot(page);
  step("trace-detail.png: the failed get_weather span");

  const { replayId, diffPath } = recordReplay(agentEnv, sourceId, `${salt}:replay`);
  step(`replayed ${sourceId} from get_weather: ${replayId}`);

  await page.goto(diffPath);
  await page.getByRole("button", { name: "Jump to first divergence" }).click();
  await waitForDivergence(page);
  outputs["diff.png"] = await stillShot(page);
  step("diff.png: the first divergence");
  await stills.close();

  let decoded = [];
  let frames = [];
  if (options.gif) {
    const motion = await newContext(browser, GIF, server.baseUrl, apiKey);
    frames = await recordGif(await motion.newPage(), { sourceId });
    await motion.close();
    decoded = frames.map(({ png, delay }) => ({ ...decodePng(png), delay }));
    outputs["demo.gif"] = await encodeGif(decoded);
    const seconds = decoded.reduce((total, frame) => total + frame.delay, 0) / 1000;
    step(`demo.gif: ${decoded.length} frames, ${seconds.toFixed(1)} s`);
  }
  await browser.close();

  mkdirSync(out, { recursive: true });
  for (const [name, bytes] of Object.entries(outputs)) {
    writeFileSync(path.join(out, name), bytes);
    console.log(`  ${path.relative(ROOT, path.join(out, name))}  ${(bytes.length / 1024).toFixed(0)} KiB`);
  }
  if (out !== DEFAULT_OUT && options.gif) {
    const manifest = decoded.map((frame) => ({
      delay: frame.delay,
      sha256: createHash("sha256").update(frame.data).digest("hex"),
    }));
    writeFileSync(path.join(out, "demo.frames.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    // Each frame as it was captured, to look at one by one.
    mkdirSync(path.join(out, "frames"), { recursive: true });
    frames.forEach(({ png }, index) => writeFileSync(path.join(out, "frames", `${String(index).padStart(2, "0")}.png`), png));
  }
}

try {
  await main();
} catch (error) {
  console.error(`\nThe capture failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  cleanUp();
}
