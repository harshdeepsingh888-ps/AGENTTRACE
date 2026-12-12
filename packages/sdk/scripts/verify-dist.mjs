// Checks the tsup build: both module formats load, export the same API,
// and ship their type declarations. Run by `npm run build`.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

const fromRequire = require(path.join(root, "dist", "index.js"));
const fromImport = await import(new URL("../dist/index.mjs", import.meta.url).href);

for (const exports of [fromRequire, fromImport]) {
  for (const name of ["createAgentTrace", "wrapOpenAI", "wrapAnthropic"]) {
    assert.equal(typeof exports[name], "function", name);
  }
  assert.equal(typeof exports.SDK_VERSION, "string");
}
assert.deepEqual(Object.keys(fromRequire).sort(), Object.keys(fromImport).sort());

for (const file of ["index.d.ts", "index.d.mts"]) {
  assert.ok(existsSync(path.join(root, "dist", file)), `dist/${file} is missing`);
}

// The built SDK runs: disabled (no key), it still runs the function.
const at = fromRequire.createAgentTrace({ logger: () => {} });
assert.equal(await at.trace("smoke", () => 42), 42);

console.log(`dist OK: ${Object.keys(fromImport).sort().join(", ")}`);
