#!/usr/bin/env node
// Turns the JSON reports cassetteTest writes (AGENTTRACE_REPORT_DIR) into a
// Markdown table, appended to $GITHUB_STEP_SUMMARY, or printed when that is
// not set. No dependencies: it runs with the Node on the runner.
//
//   node summary.mjs <report-dir>
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const STATUS = { passed: "✅ passed", failed: "❌ failed", recorded: "📼 recorded" };

/** Every report in `dir`, by name; a file that is not a report is listed as unreadable. */
export function readReports(dir) {
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => {
      try {
        const report = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
        if (typeof report !== "object" || report === null || typeof report.name !== "string" || typeof report.status !== "string") {
          throw new Error("not a cassetteTest report");
        }
        return report;
      } catch (error) {
        return { name: file, status: "unreadable", failure: error instanceof Error ? error.message : String(error) };
      }
    });
}

/** Text for a Markdown table cell: one line, pipes escaped. */
function cell(text) {
  return String(text).replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
}

function calls(report) {
  const c = report.calls;
  return c === null || c === undefined ? "" : `${c.cached} cached, ${c.live} live, ${c.blocked} blocked`;
}

/** The Markdown summary of `reports`. */
export function renderSummary(reports) {
  if (reports.length === 0) {
    return "### AgentTrace replay tests\n\nNo reports were written. Do the tests call cassetteTest from @agenttrace/sdk/testing?\n";
  }
  const failed = reports.filter((report) => report.status !== "passed" && report.status !== "recorded");
  const lines = [
    "### AgentTrace replay tests",
    "",
    `${reports.length - failed.length} of ${reports.length} passed.`,
    "",
    "| Test | Status | Calls | Divergences | Duration |",
    "| --- | --- | --- | --- | --- |",
    ...reports.map((report) =>
      [
        "",
        cell(report.name),
        STATUS[report.status] ?? `⚠️ ${cell(report.status)}`,
        calls(report),
        Array.isArray(report.divergences) ? report.divergences.length : "",
        typeof report.durationMs === "number" ? `${Math.round(report.durationMs)} ms` : "",
        "",
      ].join(" | ").trim(),
    ),
  ];
  for (const report of failed) {
    // A fence longer than any backtick run in the text, so it cannot close early.
    const failure = String(report.failure ?? "no failure message");
    const fence = "`".repeat(Math.max(3, ...[...failure.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    lines.push("", `<details><summary>${cell(report.name)}</summary>`, "", fence, failure, fence, "", "</details>");
  }
  return `${lines.join("\n")}\n`;
}

function main() {
  const dir = process.argv[2] ?? process.env.AGENTTRACE_REPORT_DIR ?? ".agenttrace/reports";
  const markdown = renderSummary(readReports(dir));
  const target = process.env.GITHUB_STEP_SUMMARY;
  if (target) {
    appendFileSync(target, markdown);
  } else {
    process.stdout.write(markdown);
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
