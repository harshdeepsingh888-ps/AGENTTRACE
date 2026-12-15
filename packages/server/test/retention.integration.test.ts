import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { Pool } from "pg";

import { createApp } from "../src/app";
import { runMigrations } from "../src/config/migrate";
import { generateApiKey } from "../src/modules/auth/api-keys";
import { createApiKeysRepository } from "../src/modules/auth/api-keys.repo";
import { findProjectIdByApiKey } from "../src/modules/auth/api-keys.service";
import { loadPricing } from "../src/modules/pricing/pricing.config";
import {
  countExpiredTraces,
  describeSweep,
  parseDays,
  parseRetentionDays,
  pruneTraces,
  retentionCutoff,
  startRetention,
} from "../src/modules/retention/retention";
import { createTracingRepository, lockTraces } from "../src/modules/tracing/tracing.repo";
import { getDiff, getSpan, getTraceDetail, getTraceOutline, ingestSpans, listTraces } from "../src/modules/tracing/tracing.service";
import type { IngestSpan } from "../src/modules/tracing/types";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || undefined;

/** Runs a TypeScript entry point with tsx: its exit code and everything it printed. */
async function run(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; output: string }> {
  const child = spawn(process.execPath, ["--import", "tsx", path.join("src", ...file.split("/")), ...args], {
    env: { ...process.env, ...env },
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, output };
}

describe("retention settings", () => {
  test("AGENTTRACE_RETENTION_DAYS: unset, empty or 0 keeps traces forever; otherwise whole days", () => {
    assert.equal(parseRetentionDays(undefined), null);
    assert.equal(parseRetentionDays(""), null);
    assert.equal(parseRetentionDays(" 0 "), null);
    assert.equal(parseRetentionDays("30"), 30);
    assert.equal(parseRetentionDays("36500"), 36_500);
    for (const bad of ["-1", "1.5", "30d", "abc", "36501", "1e3"]) {
      assert.throws(
        () => parseRetentionDays(bad),
        { message: `Invalid AGENTTRACE_RETENTION_DAYS value: ${bad} (expected a whole number of days from 0 to 36500)` },
        bad,
      );
    }
    assert.throws(() => parseDays("0", "--older-than", 1), /Invalid --older-than value: 0 \(expected a whole number of days from 1 to 36500\)/);
  });

  test("the cutoff is that many days before now, and a sweep that deletes nothing logs nothing", () => {
    const cutoff = retentionCutoff(30, new Date("2026-12-15T12:00:00.000Z"));
    assert.equal(cutoff.toISOString(), "2026-11-15T12:00:00.000Z");
    assert.equal(describeSweep({ traces: 0, spans: 0, busy: 3, durationMs: 5 }, cutoff), null);
    assert.equal(
      describeSweep({ traces: 1234, spans: 56_789, busy: 0, durationMs: 2340 }, cutoff),
      "Retention: deleted 1,234 traces and 56,789 spans started before 2026-11-15T12:00:00.000Z in 2.3 s.",
    );
    assert.equal(
      describeSweep({ traces: 1, spans: 1, busy: 1, durationMs: 40 }, cutoff),
      "Retention: deleted 1 trace and 1 span started before 2026-11-15T12:00:00.000Z in 0.0 s; 1 trace being written to waits for the next sweep.",
    );
  });

  test("a bad AGENTTRACE_RETENTION_DAYS stops the server at startup with one line", async () => {
    const { code, output } = await run("server.ts", [], {
      AGENTTRACE_RETENTION_DAYS: "thirty",
      DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:9/agenttrace",
      PORT: "4998",
    });
    assert.equal(code, 1, output);
    assert.equal(
      output.trim(),
      "AgentTrace did not start: Invalid AGENTTRACE_RETENTION_DAYS value: thirty (expected a whole number of days from 0 to 36500)",
    );
  });
});

describe(
  "retention on PostgreSQL",
  { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set: skipping the PostgreSQL retention tests" : false },
  () => {
    // Other test files share this database and write traces dated 2026, so these tests keep to traces from 1999 and 2001 and a cutoff in
    // 2000. The sweeps over every project count on that; the other tests
    // check only their own projects.
    const CUTOFF = new Date("2000-01-01T00:00:00.000Z");
    const OLD = "1999-06-01T00:00:00.000Z";
    const NEW = "2001-06-01T00:00:00.000Z";
    let pool: Pool;
    let repository: ReturnType<typeof createTracingRepository>;

    async function newProject(): Promise<string> {
      const { rows } = await pool.query<{ id: string }>("INSERT INTO projects (name) VALUES ($1) RETURNING id", [
        `retention-${randomUUID()}`,
      ]);
      return (rows[0] as { id: string }).id;
    }

    function spanAt(traceId: string, index: number, startTime: string): IngestSpan {
      const start = new Date(startTime).getTime() + index * 1000;
      return {
        traceId,
        spanId: (index + 1).toString(16).padStart(16, "0"),
        parentSpanId: index === 0 ? null : "0000000000000001",
        name: `step ${index}`,
        kind: index === 0 ? "agent" : "llm",
        status: "ok",
        startTime: new Date(start).toISOString(),
        endTime: new Date(start + 500).toISOString(),
        sequence: index,
        input: { prompt: "x".repeat(200) },
        output: { text: "y".repeat(200) },
        error: null,
        model: null,
        provider: null,
        inputTokens: null,
        outputTokens: null,
        costUsd: null,
        costSource: null,
        costNote: null,
        attributes: {},
      };
    }

    /** A trace of `spans` spans starting at `startTime`: its ID. */
    async function seedTrace(projectId: string, startTime: string, spans = 3): Promise<string> {
      const traceId = randomUUID().replaceAll("-", "");
      await repository.ingestSpans(
        projectId,
        Array.from({ length: spans }, (_, index) => spanAt(traceId, index, startTime)),
      );
      return traceId;
    }

    async function stored(projectId: string): Promise<{ traces: string[]; spans: number }> {
      const traces = await pool.query<{ trace_id: string }>(
        "SELECT trace_id FROM traces WHERE project_id = $1 ORDER BY trace_id",
        [projectId],
      );
      const spans = await pool.query<{ count: string }>("SELECT count(*) FROM spans WHERE project_id = $1", [projectId]);
      return { traces: traces.rows.map((row) => row.trace_id), spans: Number(spans.rows[0]?.count ?? 0) };
    }

    before(async () => {
      const url = TEST_DATABASE_URL ?? "";
      await runMigrations(url);
      pool = new Pool({ connectionString: url });
      repository = createTracingRepository(pool);
    });

    after(async () => {
      await pool.end();
    });

    test("deletes the traces that started before the cutoff, with their spans, in batches, in every project", async () => {
      const first = await newProject();
      const second = await newProject();
      for (let index = 0; index < 5; index += 1) {
        await seedTrace(first, OLD);
      }
      const keptFirst = [await seedTrace(first, NEW), await seedTrace(first, NEW)].sort();
      await seedTrace(second, OLD);
      await seedTrace(second, OLD);
      const keptSecond = [await seedTrace(second, NEW)];

      assert.deepEqual(await countExpiredTraces(pool, { cutoff: CUTOFF, projectId: first }), { traces: 5, spans: 15 });
      const result = await pruneTraces(pool, { cutoff: CUTOFF, batchSize: 2 });
      assert.ok(result.traces >= 7 && result.spans >= 21 && result.busy === 0, JSON.stringify(result));
      assert.deepEqual(await stored(first), { traces: keptFirst, spans: 6 });
      assert.deepEqual(await stored(second), { traces: keptSecond, spans: 3 });
      for (const projectId of [first, second]) {
        assert.deepEqual(await countExpiredTraces(pool, { cutoff: CUTOFF, projectId }), { traces: 0, spans: 0 });
      }
    });

    test("with a project, only that project's traces; a dry run's count deletes nothing", async () => {
      const mine = await newProject();
      const other = await newProject();
      await seedTrace(mine, OLD, 2);
      const untouched = await seedTrace(other, OLD, 4);

      assert.deepEqual(await countExpiredTraces(pool, { cutoff: CUTOFF, projectId: other }), { traces: 1, spans: 4 });
      assert.deepEqual(await stored(other), { traces: [untouched], spans: 4 });
      const result = await pruneTraces(pool, { cutoff: CUTOFF, projectId: mine });
      assert.deepEqual([result.traces, result.spans], [1, 2]);
      assert.deepEqual(await stored(mine), { traces: [], spans: 0 });
      assert.deepEqual(await stored(other), { traces: [untouched], spans: 4 });
      await pruneTraces(pool, { cutoff: CUTOFF, projectId: other });
    });

    test("a trace a batch of spans is being written to is left for the next sweep, never waited for", async () => {
      const projectId = await newProject();
      const busy = await seedTrace(projectId, OLD);
      const free = await seedTrace(projectId, OLD);
      const writer = await pool.connect();
      try {
        await writer.query("BEGIN");
        await lockTraces(writer, projectId, [busy]);
        const result = await pruneTraces(pool, { cutoff: CUTOFF, projectId });
        assert.deepEqual([result.traces, result.spans, result.busy], [1, 3, 1]);
        assert.deepEqual((await stored(projectId)).traces, [busy]);
        assert.equal(
          (await stored(projectId)).traces.includes(free),
          false,
        );
      } finally {
        await writer.query("ROLLBACK");
        writer.release();
      }
      const next = await pruneTraces(pool, { cutoff: CUTOFF, projectId });
      assert.deepEqual([next.traces, next.busy], [1, 0]);
      assert.deepEqual(await stored(projectId), { traces: [], spans: 0 });
    });

    test("a trace that was busy in one batch and deleted by a later one is not counted as waiting", async () => {
      const projectId = await newProject();
      const busy = await seedTrace(projectId, OLD);
      const free = await seedTrace(projectId, OLD);
      const writer = await pool.connect();
      try {
        await writer.query("BEGIN");
        await lockTraces(writer, projectId, [busy]);
        // The first batch deletes the free trace; the writer finishes during the rest after it.
        const pruning = pruneTraces(pool, { cutoff: CUTOFF, projectId, batchSize: 2, restRatio: 100 });
        while ((await stored(projectId)).traces.includes(free)) {
          await delay(5);
        }
        await writer.query("ROLLBACK");
        const result = await pruning;
        assert.deepEqual([result.traces, result.spans, result.busy], [2, 6, 0]);
        assert.deepEqual(await stored(projectId), { traces: [], spans: 0 });
      } finally {
        await writer.query("ROLLBACK");
        writer.release();
      }
    });

    test("a trace that started again after the batch was picked is kept, with its spans", async () => {
      const projectId = await newProject();
      const restarted = await seedTrace(projectId, OLD);
      await seedTrace(projectId, OLD);
      // Moves the trace past the cutoff between the batch's pick and its delete, as another
      // server's sweep and then a late span would.
      const racing = new Proxy(pool, {
        get(target, key) {
          if (key !== "connect") {
            return Reflect.get(target, key) as unknown;
          }
          return async () => {
            const client = await target.connect();
            return new Proxy(client, {
              get(inner, name) {
                const value: unknown = Reflect.get(inner, name);
                if (typeof value !== "function") {
                  return value;
                }
                return async (...args: unknown[]) => {
                  const result: unknown = await Reflect.apply(value, inner, args);
                  if (name === "query" && String(args[0]).includes("pg_try_advisory_xact_lock")) {
                    await pool.query("UPDATE traces SET started_at = $3 WHERE project_id = $1 AND trace_id = $2", [
                      projectId,
                      restarted,
                      NEW,
                    ]);
                  }
                  return result;
                };
              },
            });
          };
        },
      });
      const result = await pruneTraces(racing, { cutoff: CUTOFF, projectId });
      assert.deepEqual([result.traces, result.spans], [1, 3]);
      assert.deepEqual(await stored(projectId), { traces: [restarted], spans: 3 });
    });

    test("a span that arrives after its trace was pruned starts the trace again, with only that span", async () => {
      const projectId = await newProject();
      const traceId = await seedTrace(projectId, OLD);
      await pruneTraces(pool, { cutoff: CUTOFF, projectId });
      await repository.ingestSpans(projectId, [spanAt(traceId, 7, NEW)]);

      const trace = await repository.getTrace(projectId, traceId);
      assert.ok(trace !== null);
      assert.deepEqual([trace.trace.spanCount, trace.trace.startTime, trace.trace.name], [1, "2001-06-01T00:00:07.000Z", null]);
      await pool.query("DELETE FROM spans WHERE project_id = $1", [projectId]);
      await pool.query("DELETE FROM traces WHERE project_id = $1", [projectId]);
    });

    test("the server's sweep: first after a delay, one log line when it deletes something, none when not", async () => {
      const projectId = await newProject();
      await seedTrace(projectId, OLD, 2);
      const lines: string[] = [];
      let logged: () => void = () => undefined;
      const firstLine = new Promise<void>((resolve) => (logged = resolve));
      const retention = startRetention({
        pool,
        days: 1,
        // A day after the cutoff: traces from 1999 are expired, those from 2001 are not.
        now: () => new Date(CUTOFF.getTime() + 24 * 60 * 60 * 1000),
        firstSweepMs: 10,
        intervalMs: 60 * 60 * 1000,
        log: (line) => {
          lines.push(line);
          logged();
        },
      });
      try {
        await firstLine;
        assert.equal(lines.length, 1);
        assert.match(lines[0] ?? "", /^Retention: deleted 1 trace and 2 spans started before 2000-01-01T00:00:00\.000Z in \d+\.\d s\.$/);
        const again = await retention.sweep();
        assert.deepEqual(again === null ? null : [again.traces, again.spans], [0, 0]);
        assert.equal(lines.length, 1);
      } finally {
        retention.stop();
      }
    });

    test("a sweep whose connection drops is logged, leaves the server running, and the next one finishes", { timeout: 30_000 }, async () => {
      const projectId = await newProject();
      const traceId = await seedTrace(projectId, OLD);
      const sweepPool = new Pool({ connectionString: TEST_DATABASE_URL, application_name: `sweep-${projectId}` });
      const lines: string[] = [];
      const retention = startRetention({
        pool: sweepPool,
        days: 1,
        now: () => new Date(CUTOFF.getTime() + 24 * 60 * 60 * 1000),
        firstSweepMs: 60 * 60 * 1000,
        log: (line) => lines.push(line),
      });
      const blocker = await pool.connect();
      try {
        // Holds the sweep in its DELETE, so its connection is dropped mid-batch.
        await blocker.query("BEGIN");
        await blocker.query("SELECT 1 FROM traces WHERE project_id = $1 AND trace_id = $2 FOR UPDATE", [projectId, traceId]);
        const sweeping = retention.sweep();
        for (let dropped = 0; dropped === 0; await delay(20)) {
          const result = await pool.query(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'`,
            [`sweep-${projectId}`],
          );
          dropped = result.rowCount ?? 0;
        }
        assert.equal(await sweeping, null);
        assert.equal(lines.length, 1);
        assert.match(lines[0] ?? "", /^Retention: the sweep failed and is tried again at the next one: /);
        assert.deepEqual(await stored(projectId), { traces: [traceId], spans: 3 });

        await blocker.query("ROLLBACK");
        assert.ok(((await retention.sweep())?.traces ?? 0) >= 1);
        assert.deepEqual(await stored(projectId), { traces: [], spans: 0 });
      } finally {
        await blocker.query("ROLLBACK");
        blocker.release();
        retention.stop();
        await sweepPool.end();
      }
    });

    test("a replay whose source was pruned still opens; the source and the diff with it are 404s", async () => {
      const generated = generateApiKey();
      const apiKeys = { repository: createApiKeysRepository(pool) };
      const { projectId } = await apiKeys.repository.createApiKey(`retention-${randomUUID()}`, {
        keyHash: generated.keyHash,
        keyPrefix: generated.keyPrefix,
      });
      const pricing = loadPricing({});
      const tracing = { repository, estimateCosts: pricing.estimateCosts };
      const server = createApp({
        v1: {
          findProjectIdByApiKey: (candidate) => findProjectIdByApiKey(candidate, apiKeys),
          ingestSpans: (project, spans) => ingestSpans(project, spans, tracing),
          listTraces: (project, query) => listTraces(project, query, tracing),
          getTraceDetail: (project, traceId) => getTraceDetail(project, traceId, tracing),
          getTraceOutline: (project, traceId) => getTraceOutline(project, traceId, tracing),
          getSpan: (project, traceId, spanId) => getSpan(project, traceId, spanId, tracing),
          getCassette: () => Promise.reject(new Error("not used")),
          getDiff: (project, base, head) => getDiff(project, base, head, tracing),
          pricing: pricing.info,
          ingestMaxBodyBytes: 5 * 1024 * 1024,
        },
      }).listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const headers = { authorization: `Bearer ${generated.key}`, "content-type": "application/json" };
      const get = async (pathname: string) => {
        const response = await fetch(`${baseUrl}${pathname}`, { headers });
        return { status: response.status, body: (await response.json()) as Record<string, unknown> };
      };
      const wire = (traceId: string, spanId: string, startTime: string, attributes: Record<string, unknown> = {}) => ({
        traceId,
        spanId,
        parentSpanId: spanId.endsWith("1") ? undefined : spanId.slice(0, 15) + "1",
        name: spanId,
        kind: "agent",
        status: "ok",
        startTime,
        endTime: new Date(new Date(startTime).getTime() + 1000).toISOString(),
        attributes,
      });
      try {
        const source = randomUUID().replaceAll("-", "");
        const replay = randomUUID().replaceAll("-", "");
        const replayOf = { traceId: source, spanId: "a000000000000002" };
        const response = await fetch(`${baseUrl}/v1/spans`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            spans: [
              wire(source, "a000000000000001", OLD),
              wire(source, "a000000000000002", OLD),
              wire(replay, "b000000000000001", NEW, {
                "agenttrace.replay.source_trace_id": replayOf.traceId,
                "agenttrace.replay.from_span_id": replayOf.spanId,
              }),
            ],
          }),
        });
        assert.equal(response.status, 200, await response.text());

        const pruned = await pruneTraces(pool, { cutoff: CUTOFF, projectId });
        assert.deepEqual([pruned.traces, pruned.spans], [1, 2]);

        for (const payloads of ["true", "false"]) {
          const opened = await get(`/v1/traces/${replay}?payloads=${payloads}`);
          assert.equal(opened.status, 200, JSON.stringify(opened.body));
          assert.deepEqual((opened.body.trace as { replayOf: unknown }).replayOf, replayOf);
        }
        const listed = await get(`/v1/traces?replayOf=${source}`);
        assert.deepEqual(
          (listed.body.traces as Array<{ traceId: string }>).map((trace) => trace.traceId),
          [replay],
        );
        for (const pathname of [`/v1/traces/${source}?payloads=false`, `/v1/diff?base=${source}&head=${replay}`]) {
          const gone = await get(pathname);
          assert.equal(gone.status, 404, pathname);
          assert.equal((gone.body.error as { code: string }).code, "NOT_FOUND", pathname);
        }
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await pool.query("DELETE FROM spans WHERE project_id = $1", [projectId]);
        await pool.query("DELETE FROM traces WHERE project_id = $1", [projectId]);
      }
    });

    test("npm run traces:prune: a dry run says what it would delete, then it deletes; bad arguments exit 1", async () => {
      const projectId = await newProject();
      await seedTrace(projectId, OLD, 2);
      const kept = await seedTrace(projectId, new Date().toISOString(), 1);
      const env = { DATABASE_URL: TEST_DATABASE_URL };
      // 9,000 days ago is in 2002: the 1999 trace is older, today's is not.
      const args = ["--older-than", "9000", "--project", projectId];

      const dry = await run("scripts/prune-traces.ts", [...args, "--dry-run"], env);
      assert.equal(dry.code, 0, dry.output);
      assert.match(
        dry.output.trim(),
        new RegExp(`^Would delete 1 trace and 2 spans started before 2002-\\S+ in project ${projectId}\\. Nothing was deleted\\.$`),
      );
      assert.equal((await stored(projectId)).traces.length, 2);

      const real = await run("scripts/prune-traces.ts", args, env);
      assert.equal(real.code, 0, real.output);
      assert.match(real.output.trim(), new RegExp(`^Deleted 1 trace and 2 spans started before 2002-\\S+ in project ${projectId} in \\d+\\.\\d s\\.$`));
      assert.deepEqual(await stored(projectId), { traces: [kept], spans: 1 });

      for (const bad of [["--older-than", "0"], ["--project", projectId], ["--older-than", "30", "--project", "not-a-uuid"]]) {
        const result = await run("scripts/prune-traces.ts", bad, env);
        assert.equal(result.code, 1, `${bad.join(" ")}: ${result.output}`);
        assert.match(result.output, /Usage: npm run traces:prune -- --older-than <days> \[--project <id>\] \[--dry-run\]/);
      }
      const unknown = randomUUID();
      const missing = await run("scripts/prune-traces.ts", ["--older-than", "30", "--project", unknown], env);
      assert.equal(missing.code, 1, missing.output);
      assert.equal(
        missing.output.trim(),
        `No project has the ID ${unknown}. npm run keys:create prints a project's ID when it makes a key.`,
      );
      await pool.query("DELETE FROM spans WHERE project_id = $1", [projectId]);
      await pool.query("DELETE FROM traces WHERE project_id = $1", [projectId]);
    });
  },
);
