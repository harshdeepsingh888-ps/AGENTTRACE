// Checks the tsup build: both module formats load, export the same API,
// and ship their type declarations. Run by `npm run build`.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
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

// No runtime dependencies, and the build imports nothing but Node built-ins.
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
  assert.equal(pkg[field], undefined, `package.json has ${field}`);
}
for (const file of ["index.js", "index.mjs"]) {
  const code = readFileSync(path.join(root, "dist", file), "utf8");
  const specifiers = [...code.matchAll(/(?:require\(|from\s*|import\()\s*["']([^"']+)["']/g)].map((m) => m[1]);
  const external = specifiers.filter(
    (s) => !s.startsWith("node:") && !s.startsWith(".") && !builtinModules.includes(s),
  );
  assert.deepEqual(external, [], `dist/${file} imports ${external.join(", ")}`);
}

// The built SDK runs: disabled (no key), it still runs the function.
const at = fromRequire.createAgentTrace({ logger: () => {} });
assert.equal(await at.trace("smoke", () => 42), 42);

console.log(`dist OK: ${Object.keys(fromImport).sort().join(", ")}`);
