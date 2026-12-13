// Runs the Playwright smoke test with E2E=1 set, so `npm run test:e2e`
// works the same in PowerShell, cmd and POSIX shells. With
// --update-screenshots it also sets UPDATE_SCREENSHOTS=1, and the test
// writes the README's screenshots to docs/screenshots/ instead of
// Playwright's output directory. Other arguments go to `playwright test`.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const cli = require.resolve("@playwright/test/cli");

const args = process.argv.slice(2);
const env = { ...process.env, E2E: "1" };
const flag = args.indexOf("--update-screenshots");
if (flag !== -1) {
  args.splice(flag, 1);
  env.UPDATE_SCREENSHOTS = "1";
}

const child = spawn(process.execPath, [cli, "test", ...args], { stdio: "inherit", env });
child.on("error", (error) => {
  console.error(error);
  process.exit(1);
});
child.on("exit", (code, signal) => {
  process.exit(code ?? (signal === null ? 0 : 1));
});
