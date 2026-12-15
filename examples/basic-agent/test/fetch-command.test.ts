import assert from "node:assert/strict";
import test from "node:test";

import { fetchCommand } from "../src/fetch-command";

const URL = "http://localhost:4000/v1/traces/e1d55672316a44ac0881f7b9636d65bb";

test("Linux and macOS get curl with the shell's $AGENTTRACE_API_KEY", () => {
  for (const platform of ["linux", "darwin"] as const) {
    assert.equal(
      fetchCommand(URL, platform, {}),
      `curl -H "Authorization: Bearer $AGENTTRACE_API_KEY" ${URL}`,
    );
  }
});

test("Windows gets curl.exe with $env:AGENTTRACE_API_KEY, which PowerShell reads", () => {
  assert.equal(
    fetchCommand(URL, "win32", {}),
    `curl.exe -H "Authorization: Bearer $env:AGENTTRACE_API_KEY" ${URL}`,
  );
});

test("Git Bash on Windows (MSYSTEM is set) gets the POSIX form", () => {
  assert.equal(
    fetchCommand(URL, "win32", { MSYSTEM: "MINGW64" }),
    `curl -H "Authorization: Bearer $AGENTTRACE_API_KEY" ${URL}`,
  );
});
