import path from "node:path";

import dotenv from "dotenv";

/**
 * The repository's root .env. npm runs workspace scripts from the
 * package's own folder, so dotenv's default (a .env in the current
 * directory) would miss the one the README tells you to create at the
 * root. The path is the same from src/config and dist/config.
 */
export const ROOT_ENV_FILE = path.resolve(__dirname, "..", "..", "..", "..", ".env");

// Like dotenv/config: a missing file is fine, and variables already set
// in the environment win over the file.
dotenv.config({ path: ROOT_ENV_FILE });
