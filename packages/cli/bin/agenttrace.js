#!/usr/bin/env node
// The `agenttrace` command. It only loads the built CLI, dist/cli.js.
//
// npm links a package's command at install time and silently skips it when
// its file is missing. dist/ is not in a fresh clone, so the command points
// at this committed file instead: `npx agenttrace` then works after
// `npm install` and `npm run build`, in that order.
const { existsSync } = require("node:fs");
const path = require("node:path");

const cli = path.join(__dirname, "..", "dist", "cli.js");
if (existsSync(cli)) {
  require(cli);
} else {
  console.error("agenttrace: the CLI is not built. Run `npm run build` in the repository first.");
  process.exitCode = 1;
}
