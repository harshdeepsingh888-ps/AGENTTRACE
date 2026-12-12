import "../config/env";

import { parseArgs } from "node:util";

import { pool } from "../config/db";
import { createApiKeyForProject } from "../modules/auth/api-keys.service";

const USAGE = 'Usage: npm run keys:create -- --project "<project name>"';

/**
 * Creates the project if needed, issues a key, and prints it. The key is
 * printed exactly once: only its hash is stored, so it cannot be shown
 * again.
 */
async function main(): Promise<void> {
  const { values } = parseArgs({ options: { project: { type: "string" } } });
  const projectName = values.project;

  if (projectName === undefined || projectName.trim() === "") {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  if (process.env.DATABASE_URL === undefined || process.env.DATABASE_URL.trim() === "") {
    console.error("DATABASE_URL is not set. Copy .env.example to .env first.");
    process.exitCode = 1;
    return;
  }

  try {
    const issued = await createApiKeyForProject(projectName);

    console.log(
      issued.projectCreated
        ? `Created project "${projectName.trim()}" (${issued.projectId}).`
        : `Using existing project "${projectName.trim()}" (${issued.projectId}).`,
    );
    console.log(`API key (prefix ${issued.keyPrefix}). Store it now; it will not be shown again:`);
    console.log("");
    console.log(`  ${issued.key}`);
    console.log("");
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error("Could not create an API key:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
