import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { SDK_VERSION, USER_AGENT } from "../src/version";

test("SDK_VERSION is the version in package.json", () => {
  const packageJson = JSON.parse(
    readFileSync(path.join(__dirname, "..", "package.json"), "utf8"),
  ) as { version: string };

  assert.equal(SDK_VERSION, packageJson.version);
});

test("the User-Agent names the SDK and its version", () => {
  assert.equal(USER_AGENT, `agenttrace-sdk-js/${SDK_VERSION}`);
});
