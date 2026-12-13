#!/usr/bin/env node
// Runs a command with environment variables set, the same way in
// PowerShell, cmd and POSIX shells (where `VAR=1 cmd` is not portable):
//
//   node scripts/with-env.mjs AGENTTRACE_RECORD=all -- tsx --test test/x.test.ts
//
// Exits with the command's exit code.
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const separator = args.indexOf("--");
if (separator < 1 || separator === args.length - 1) {
  console.error("usage: node scripts/with-env.mjs NAME=value [NAME=value ...] -- command [args ...]");
  process.exit(2);
}
const env = { ...process.env };
for (const assignment of args.slice(0, separator)) {
  const equals = assignment.indexOf("=");
  if (equals < 1) {
    console.error(`with-env: expected NAME=value, got ${JSON.stringify(assignment)}`);
    process.exit(2);
  }
  env[assignment.slice(0, equals)] = assignment.slice(equals + 1);
}
const [command, ...commandArgs] = args.slice(separator + 1);
// A shell on Windows, to find npm's .cmd shims (tsx.cmd) on the PATH.
const result = spawnSync(command, commandArgs, { stdio: "inherit", env, shell: process.platform === "win32" });
if (result.error !== undefined) {
  console.error(`with-env: could not run ${command}: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
