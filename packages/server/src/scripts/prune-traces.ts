import "../config/env";

import { parseArgs } from "node:util";

import { pool } from "../config/db";
import {
  countExpiredTraces,
  describeCounts,
  parseDays,
  pruneTraces,
  retentionCutoff,
} from "../modules/retention/retention";

const USAGE = "Usage: npm run traces:prune -- --older-than <days> [--project <id>] [--dry-run]";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Deletes, once, the traces (with their spans) that started more than
 * --older-than days ago, in every project or in --project only. With
 * --dry-run it only says what it would delete.
 */
async function main(): Promise<void> {
  let options: { days: number; projectId: string | undefined; dryRun: boolean };
  try {
    const { values } = parseArgs({
      options: {
        "older-than": { type: "string" },
        project: { type: "string" },
        "dry-run": { type: "boolean", default: false },
      },
    });
    if (values["older-than"] === undefined) {
      throw new Error("--older-than is required.");
    }
    const projectId = values.project?.trim();
    if (projectId !== undefined && !UUID.test(projectId)) {
      throw new Error(`--project takes a project ID (a UUID), not ${JSON.stringify(values.project)}.`);
    }
    options = {
      days: parseDays(values["older-than"], "--older-than", 1),
      projectId: projectId?.toLowerCase(),
      dryRun: values["dry-run"],
    };
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  if (process.env.DATABASE_URL === undefined || process.env.DATABASE_URL.trim() === "") {
    console.error("DATABASE_URL is not set. Copy .env.example to .env first.");
    process.exitCode = 1;
    return;
  }

  const cutoff = retentionCutoff(options.days, new Date());
  const scope = options.projectId === undefined ? "in every project" : `in project ${options.projectId}`;
  try {
    if (options.projectId !== undefined) {
      const found = await pool.query("SELECT 1 FROM projects WHERE id = $1::uuid", [options.projectId]);
      if (found.rowCount === 0) {
        console.error(`No project has the ID ${options.projectId}. npm run keys:create prints a project's ID when it makes a key.`);
        process.exitCode = 1;
        return;
      }
    }
    if (options.dryRun) {
      const expired = await countExpiredTraces(pool, { cutoff, projectId: options.projectId });
      console.log(`Would delete ${describeCounts(expired)} started before ${cutoff.toISOString()} ${scope}. Nothing was deleted.`);
      return;
    }
    const result = await pruneTraces(pool, { cutoff, projectId: options.projectId });
    console.log(
      `Deleted ${describeCounts(result)} started before ${cutoff.toISOString()} ${scope} in ${(result.durationMs / 1000).toFixed(1)} s.`,
    );
    if (result.busy > 0) {
      console.log(
        `${result.busy.toLocaleString("en-US")} ${result.busy === 1 ? "trace was" : "traces were"} being written to and left alone; run it again to delete them.`,
      );
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error("Could not prune traces:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
