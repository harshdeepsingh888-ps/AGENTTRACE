import { defineConfig } from "tsup";

// ESM and CommonJS builds with their own declaration files. Without a
// "type" field in package.json, tsup names them index.mjs/index.d.mts
// and index.js/index.d.ts, which is what "exports" points at.
export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  target: "node20",
  platform: "node",
  splitting: false,
  treeshake: true,
});
