import "../config/env";

import { parseArgs } from "node:util";

import { pool } from "../config/db";
import { isApiKeyPrefix } from "../modules/auth/api-keys";
import { revokeApiKeys } from "../modules/auth/api-keys.repo";

const USAGE = "Usage: npm run keys:revoke -- --prefix at_XXXXXXXX [--all]";

/**
 * Revokes the API key with the given prefix: its first 11 characters, which
 * keys:create printed. It never prints what it was given, in case that is a
 * whole key. If several active keys share the prefix it revokes none,
 * unless --all is given.
 */
async function main(): Promise<void> {
  let prefix: string;
  let all: boolean;
  try {
    const { values } = parseArgs({ options: { prefix: { type: "string" }, all: { type: "boolean", default: false } } });
    if (values.prefix === undefined || !isApiKeyPrefix(values.prefix.trim())) {
      throw new Error("not a key prefix");
    }
    prefix = values.prefix.trim();
    all = values.all;
  } catch {
    // Not the error's own message: parseArgs quotes the arguments in it.
    console.error("--prefix takes the first 11 characters of the key (at_ and 8 more), not the whole key.");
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
    const { revokedProjects, active, alreadyRevoked } = await revokeApiKeys(pool, prefix, { all });
    for (const project of revokedProjects) {
      console.log(`Revoked the key ${prefix} of project "${project}".`);
    }
    if (revokedProjects.length > 0) {
      return;
    }
    process.exitCode = 1;
    if (active > 1) {
      console.error(`${active} active keys have the prefix ${prefix}. None was revoked; add --all to revoke them all.`);
    } else if (alreadyRevoked > 0) {
      console.error(`The key ${prefix} was already revoked.`);
    } else {
      console.error(`No key has the prefix ${prefix}.`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error("Could not revoke the API key:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
