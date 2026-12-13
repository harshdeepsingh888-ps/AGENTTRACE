import { readFileSync } from "node:fs";

import { defineConfig } from "tsup";

const { version } = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };

// One CommonJS file with a shebang: the bin runs on Node 20 and later with
// no dependencies, from npx, a global install or node_modules/.bin.
export default defineConfig({
  entry: ["src/cli.ts"],
  format: ["cjs"],
  clean: true,
  target: "node20",
  platform: "node",
  banner: { js: "#!/usr/bin/env node" },
  define: { CLI_VERSION: JSON.stringify(version) },
});
