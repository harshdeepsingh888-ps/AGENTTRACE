import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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

test(
  "the Windows command works in Windows PowerShell",
  { skip: process.platform !== "win32" && "Windows only" },
  async () => {
    // Answers 200 only to the key in the environment.
    const server = createServer((request, response) => {
      response.statusCode = request.headers.authorization === "Bearer at_shell_key" ? 200 : 401;
      response.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const { port } = server.address() as AddressInfo;
      // As printed, plus flags that print only the status.
      const command = fetchCommand(`http://127.0.0.1:${port}/v1/traces/x`, "win32", {}).replace(
        "curl.exe ",
        'curl.exe -s -o NUL -w "%{http_code}" ',
      );
      // Not spawnSync: it would block this process, and the server with it.
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
        env: { ...process.env, AGENTTRACE_API_KEY: "at_shell_key" },
      });
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      await once(child, "close");
      assert.equal(stdout.trim(), "200");
    } finally {
      server.close();
    }
  },
);
