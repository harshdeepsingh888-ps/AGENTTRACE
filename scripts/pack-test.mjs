#!/usr/bin/env node
// The packages as npm would publish them: packs @agenttrace/sdk and
// @agenttrace/cli (built first: npm run build), installs both tarballs in
// an empty temp project, and checks
// - the SDK and @agenttrace/sdk/testing import from ESM and require from CJS,
//   and share one tracer (cassetteTest accepts an AgentTrace the main entry made);
// - the types resolve under TypeScript's nodenext and bundler resolution;
// - the agenttrace bin runs.
//
//   node scripts/pack-test.mjs
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WINDOWS = process.platform === "win32";
const dir = mkdtempSync(path.join(tmpdir(), "agenttrace-pack-"));

function run(command, args, cwd = dir) {
  // A shell on Windows for npm and npx only, to find npm.cmd and the .cmd
  // bin shims; node itself runs without one (its path has a space).
  const shell = WINDOWS && command !== process.execPath;
  return execFileSync(command, args, { cwd, encoding: "utf8", shell, stdio: ["ignore", "pipe", "inherit"] });
}

function step(name, fn) {
  process.stdout.write(`- ${name} ... `);
  const result = fn();
  console.log(result ?? "ok");
}

try {
  const tarballs = [];
  step("npm pack", () => {
    for (const pkg of ["packages/sdk", "packages/cli"]) {
      const [packed] = JSON.parse(run("npm", ["pack", "--json", "--pack-destination", dir], path.join(ROOT, pkg)));
      const files = packed.files.map((file) => file.path);
      for (const required of ["LICENSE", "README.md", "package.json"]) {
        if (!files.includes(required)) throw new Error(`${packed.name}: the tarball has no ${required}`);
      }
      const strays = files.filter((file) => !/^(bin\/|dist\/|LICENSE$|README\.md$|package\.json$)/.test(file));
      if (strays.length > 0) throw new Error(`${packed.name}: unexpected files in the tarball: ${strays.join(", ")}`);
      tarballs.push(path.join(dir, packed.filename));
    }
    return tarballs.map((file) => path.basename(file)).join(", ");
  });

  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "pack-test", version: "0.0.0", private: true }));
  step("npm install the tarballs", () => {
    run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", ...tarballs]);
  });

  const check = `
    const at = sdk.createAgentTrace({ enabled: false });
    if (typeof sdk.agentTraceMiddleware !== "function" || typeof sdk.wrapOpenAI !== "function") throw new Error("SDK exports missing");
    const recorded = await at.record(() => at.trace("pack", async () => 42));
    if (recorded.outcome.value !== 42 || recorded.cassette.spans.length !== 1) throw new Error("at.record");
    let error;
    try {
      await testing.cassetteTest({ agentTrace: at, cassette: "missing.cassette.json", record: "none", run: () => 1 });
    } catch (caught) { error = caught; }
    if (!(error instanceof testing.CassetteTestError)) throw new Error("cassetteTest did not throw CassetteTestError: " + error);
    console.log("SDK " + sdk.SDK_VERSION);
  `;
  step("ESM import", () => {
    writeFileSync(path.join(dir, "esm.mjs"), `import * as sdk from "@agenttrace/sdk";\nimport * as testing from "@agenttrace/sdk/testing";\n${check}`);
    return run(process.execPath, ["esm.mjs"]).trim();
  });
  step("CJS require", () => {
    writeFileSync(
      path.join(dir, "cjs.cjs"),
      `const sdk = require("@agenttrace/sdk");\nconst testing = require("@agenttrace/sdk/testing");\n(async () => {${check}})().catch((e) => { console.error(e); process.exit(1); });`,
    );
    return run(process.execPath, ["cjs.cjs"]).trim();
  });

  step("types (nodenext and bundler)", () => {
    writeFileSync(
      path.join(dir, "types.mts"),
      [
        'import { createAgentTrace, agentTraceMiddleware, type Cassette } from "@agenttrace/sdk";',
        'import { cassetteTest, CassetteTestError, type CassetteTestOptions } from "@agenttrace/sdk/testing";',
        "const at = createAgentTrace({ enabled: false });",
        "const options: CassetteTestOptions<number> = { agentTrace: at, cassette: 'x.cassette.json', run: () => 1 };",
        "export const used: unknown[] = [agentTraceMiddleware, cassetteTest, CassetteTestError, options, null as Cassette | null];",
        "",
      ].join("\n"),
    );
    const tsc = path.join(ROOT, "node_modules", "typescript", "bin", "tsc");
    const common = ["--noEmit", "--strict", "--target", "es2022", "--typeRoots", path.join(ROOT, "node_modules", "@types"), "--types", "node", "types.mts"];
    run(process.execPath, [tsc, "--module", "nodenext", "--moduleResolution", "nodenext", ...common]);
    run(process.execPath, [tsc, "--module", "esnext", "--moduleResolution", "bundler", ...common]);
  });

  step("agenttrace --help", () => {
    const help = run("npx", ["--no-install", "agenttrace", "--help"]);
    if (!help.includes("agenttrace pull <traceId>")) throw new Error(`unexpected help:\n${help}`);
    return run("npx", ["--no-install", "agenttrace", "--version"]).trim();
  });
  console.log("pack test OK");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
