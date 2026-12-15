import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { Pool } from "pg";

import { runMigrations } from "../src/config/migrate";
import { generateApiKey } from "../src/modules/auth/api-keys";
import { createApiKeysRepository } from "../src/modules/auth/api-keys.repo";
import { lockTraces } from "../src/modules/tracing/tracing.repo";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || undefined;

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
}

async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await condition())) {
    await delay(20);
  }
}

test(
  "the server keeps running when PostgreSQL drops its connections, idle or in use, and reconnects",
  { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set" : false, timeout: 60_000 },
  async () => {
    const url = TEST_DATABASE_URL ?? "";
    await runMigrations(url);
    const pool = new Pool({ connectionString: url });
    // Names the server's connections, so only those are dropped: other test
    // files share this PostgreSQL.
    const name = `restart-${randomUUID()}`;
    const serverUrl = new URL(url);
    serverUrl.searchParams.set("application_name", name);
    const port = await freePort();
    const child = spawn(process.execPath, ["--import", "tsx", path.join("src", "server.ts")], {
      env: { ...process.env, DATABASE_URL: serverUrl.href, PORT: String(port), MIGRATE_ON_START: "", AGENTTRACE_RETENTION_DAYS: "" },
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const running = () => assert.equal(child.exitCode, null, output);
    const health = async () => (await fetch(`http://127.0.0.1:${port}/healthz`)).status;
    /** What a restarting PostgreSQL does to its connections; `state` picks idle ones or ones in use. */
    const drop = async (state: "idle" | "active") => {
      await until(async () => {
        running();
        const { rowCount } = await pool.query(
          "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1 AND state = $2 AND ($2 = 'idle' OR wait_event_type = 'Lock')",
          [name, state],
        );
        return (rowCount ?? 0) > 0;
      });
    };

    const blocker = await pool.connect();
    try {
      await until(() => {
        running();
        return output.includes("listening");
      });
      assert.equal(await health(), 200);

      await drop("idle");
      await until(() => {
        running();
        return output.includes("PostgreSQL closed an idle connection");
      });
      assert.equal(await health(), 200);

      // In use: an ingest request waiting for a trace's lock.
      const generated = generateApiKey();
      const { projectId } = await createApiKeysRepository(pool).createApiKey(name, {
        keyHash: generated.keyHash,
        keyPrefix: generated.keyPrefix,
      });
      const traceId = randomUUID().replaceAll("-", "");
      const ingest = () =>
        fetch(`http://127.0.0.1:${port}/v1/spans`, {
          method: "POST",
          headers: { authorization: `Bearer ${generated.key}`, "content-type": "application/json" },
          body: JSON.stringify({
            spans: [
              {
                traceId,
                spanId: "a000000000000001",
                name: "agent",
                kind: "agent",
                status: "ok",
                startTime: "2026-03-01T10:00:00.000Z",
                endTime: "2026-03-01T10:00:01.000Z",
              },
            ],
          }),
        });
      await blocker.query("BEGIN");
      await lockTraces(blocker, projectId, [traceId]);
      const waiting = ingest();
      await drop("active");
      assert.equal((await waiting).status, 500);
      await blocker.query("ROLLBACK");
      running();
      assert.equal((await ingest()).status, 200);
      running();
    } finally {
      blocker.release(true);
      child.kill();
      await pool.end();
    }
  },
);
