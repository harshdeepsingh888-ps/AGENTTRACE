import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

import { readReports, renderSummary } from "./summary.mjs";

const SCRIPT = fileURLToPath(new URL("./summary.mjs", import.meta.url));
const dir = mkdtempSync(path.join(tmpdir(), "replay-summary-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const passed = {
  name: "weather agent",
  cassette: "test/cassettes/weather.cassette.json",
  status: "passed",
  durationMs: 41.6,
  calls: { cached: 3, live: 1, blocked: 0 },
  divergences: [],
  failure: null,
};
const failed = {
  name: "quiz | deadlocks",
  cassette: "test/cassettes/quiz.cassette.json",
  status: "failed",
  durationMs: 12,
  calls: { cached: 1, live: 1, blocked: 0 },
  divergences: [{ kind: "input_mismatch", region: "before", name: "chat", message: "changed" }],
  failure: "1 difference:\n  input_mismatch: chat ```changed```",
};

test("renderSummary: a table row per report, and the failures in full", () => {
  const markdown = renderSummary([passed, failed]);
  assert.match(markdown, /1 of 2 passed\./);
  assert.match(markdown, /\| weather agent \| ✅ passed \| 3 cached, 1 live, 0 blocked \| 0 \| 42 ms \|/);
  assert.match(markdown, /\| quiz \\\| deadlocks \| ❌ failed \| 1 cached, 1 live, 0 blocked \| 1 \| 12 ms \|/);
  // The failure's own backticks cannot close the fence around it.
  assert.match(markdown, /<summary>quiz \\\| deadlocks<\/summary>\n\n````\n1 difference:\n  input_mismatch: chat ```changed```\n````/);
});

test("renderSummary: no reports says so", () => {
  assert.match(renderSummary([]), /No reports were written/);
});

test("readReports: sorted, and a broken file is listed, not thrown", () => {
  writeFileSync(path.join(dir, "b.json"), JSON.stringify(failed));
  writeFileSync(path.join(dir, "a.json"), JSON.stringify(passed));
  writeFileSync(path.join(dir, "c.json"), "{ nope");
  writeFileSync(path.join(dir, "notes.txt"), "ignored");
  const reports = readReports(dir);
  assert.deepEqual(
    reports.map((report) => [report.name, report.status]),
    [
      ["weather agent", "passed"],
      ["quiz | deadlocks", "failed"],
      ["c.json", "unreadable"],
    ],
  );
  assert.deepEqual(readReports(path.join(dir, "missing")), []);
});

test("the script appends to GITHUB_STEP_SUMMARY", () => {
  const summary = path.join(dir, "summary.md");
  writeFileSync(summary, "before\n");
  execFileSync(process.execPath, [SCRIPT, dir], { env: { ...process.env, GITHUB_STEP_SUMMARY: summary } });
  const text = readFileSync(summary, "utf8");
  assert.ok(text.startsWith("before\n### AgentTrace replay tests"));
  assert.match(text, /⚠️ unreadable/);
});
