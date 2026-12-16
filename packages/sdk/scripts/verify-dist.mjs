// Checks the tsup build: both module formats load, export the same API,
// and ship their type declarations. Run by `npm run build`.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

// No settings from the shell: with a key, the checks below would send their
// traces to a real server, and with REINCARN8_REPORT_DIR they would write a
// failing report among your own.
for (const name of Object.keys(process.env)) {
  if (name.toUpperCase().startsWith("REINCARN8_")) {
    delete process.env[name];
  }
}

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

const fromRequire = require(path.join(root, "dist", "index.js"));
const fromImport = await import(new URL("../dist/index.mjs", import.meta.url).href);

for (const exports of [fromRequire, fromImport]) {
  for (const name of ["createReincarn8", "wrapOpenAI", "wrapAnthropic"]) {
    assert.equal(typeof exports[name], "function", name);
  }
  assert.equal(typeof exports.SDK_VERSION, "string");
}
assert.deepEqual(Object.keys(fromRequire).sort(), Object.keys(fromImport).sort());

// @reincarn8/sdk/testing, in both formats.
const testingRequire = require(path.join(root, "dist", "testing.js"));
const testingImport = await import(new URL("../dist/testing.mjs", import.meta.url).href);
for (const exports of [testingRequire, testingImport]) {
  for (const name of ["cassetteTest", "loadCassette", "saveCassette", "CassetteTestError"]) {
    assert.equal(typeof exports[name], "function", `testing ${name}`);
  }
}

for (const file of ["index.d.ts", "index.d.mts", "testing.d.ts", "testing.d.mts"]) {
  assert.ok(existsSync(path.join(root, "dist", file)), `dist/${file} is missing`);
}

// No runtime dependencies, and the build imports nothing but Node built-ins.
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
  assert.equal(pkg[field], undefined, `package.json has ${field}`);
}
// Every built file, chunks included.
for (const file of readdirSync(path.join(root, "dist")).filter((name) => /\.m?js$/.test(name))) {
  const code = readFileSync(path.join(root, "dist", file), "utf8");
  const specifiers = [...code.matchAll(/(?:require\(|from\s*|import\()\s*["']([^"']+)["']/g)].map((m) => m[1]);
  const external = specifiers.filter(
    (s) => !s.startsWith("node:") && !s.startsWith(".") && !builtinModules.includes(s),
  );
  assert.deepEqual(external, [], `dist/${file} imports ${external.join(", ")}`);
}

// The built SDK runs: disabled (no key), it still runs the function.
const r8 = fromRequire.createReincarn8({ logger: () => {} });
assert.equal(await r8.trace("smoke", () => 42), 42);

// testing sees the Reincarn8 the main entry made (one shared tracer chunk),
// in both formats: a record and a replay of one trace, no file written.
for (const [main, testing] of [[fromRequire, testingRequire], [fromImport, testingImport]]) {
  const keyless = main.createReincarn8({ logger: () => {} });
  const recorded = await keyless.record(() => keyless.trace("smoke", () => 42));
  assert.equal(recorded.cassette.spans.length, 1);
  await assert.rejects(
    testing.cassetteTest({ reincarn8: keyless, cassette: path.join(root, "dist", "no.cassette.json"), run: () => 1, record: "none" }),
    (error) => error instanceof testing.CassetteTestError && /no cassette/.test(error.message),
  );
}

console.log(`dist OK: ${Object.keys(fromImport).sort().join(", ")}`);
