import { defineConfig } from "tsup";

// ESM and CommonJS builds with their own declaration files. Without a
// "type" field in package.json, tsup names them index.mjs/index.d.mts
// and index.js/index.d.ts, which is what "exports" points at.
//
// Two entries, the SDK and @agenttrace/sdk/testing, split so that the code
// they share is one chunk per format: testing finds the tracer behind an
// AgentTrace the main entry created.
export default defineConfig({
  entry: ["src/index.ts", "src/testing.ts"],
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  target: "node20",
  platform: "node",
  splitting: true,
  treeshake: true,
});
