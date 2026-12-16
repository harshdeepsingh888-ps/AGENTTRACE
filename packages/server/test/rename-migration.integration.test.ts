import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";

import { Pool } from "pg";

import { createReincarn8 } from "../../sdk/src/index";
import { createApp } from "../src/app";
import { runMigrations } from "../src/config/migrate";
import { createTracingRepository } from "../src/modules/tracing/tracing.repo";
import { getCassette, ingestSpans } from "../src/modules/tracing/tracing.service";
import type { IngestSpan } from "../src/modules/tracing/types";
import type { JsonObject } from "../src/shared/json";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || undefined;
const migration = (name: string) => fs.readFileSync(path.join(__dirname, "..", "migrations", name), "utf8");
const TO_OBSYRA = "009_rename_attribute_keys.sql";
const TO_REINCARN8 = "010_rename_obsyra_keys.sql";

/** The project's earlier names, and the migrations a span stored under each goes through. */
const RENAMES = [
  { old: "agenttrace.", migrations: [TO_OBSYRA, TO_REINCARN8] },
  { old: "obsyra.", migrations: [TO_REINCARN8] },
] as const;

/** Payloads before and after, as stored text: the order of the keys is part of a recording. */
const payloads = (OLD: string): ReadonlyArray<{ name: string; before: string; after: string }> => [
  {
    name: "an oversized value",
    before: `{"${OLD}truncated":true,"limitBytes":1024,"sha256":"ab","preview":"{\\"${OLD}truncated\\":1…"}`,
    after: `{"reincarn8.truncated":true,"limitBytes":1024,"sha256":"ab","preview":"{\\"${OLD}truncated\\":1…"}`,
  },
  {
    name: "streamed tool inputs, nested, with their keys in recorded order",
    before: `{"zebra":1,"content":[{"type":"tool_use","${OLD}input_json":"{}","a":1},{"${OLD}input_json":"[]"}]}`,
    after: `{"zebra":1,"content":[{"type":"tool_use","reincarn8.input_json":"{}","a":1},{"reincarn8.input_json":"[]"}]}`,
  },
  {
    name: "binary data, spaced as JSONB wrote it before migration 006",
    before: `{"file": {"sha256": "cd", "${OLD}bytes" : 3}}`,
    after: `{"file": {"sha256": "cd", "reincarn8.bytes" : 3}}`,
  },
  {
    name: "other keys, and the words in a string, stay",
    before: `{"${OLD}mine":1,"text":"${OLD}bytes","list":["${OLD}truncated"],"quoted":"\\"${OLD}bytes\\": 1"}`,
    after: `{"${OLD}mine":1,"text":"${OLD}bytes","list":["${OLD}truncated"],"quoted":"\\"${OLD}bytes\\": 1"}`,
  },
];

for (const { old: OLD, migrations } of RENAMES) {
  test(
    `${OLD}* keys become reincarn8.* (${migrations.join(", ")}), other spans stay, and a second run changes nothing`,
    { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set" : false },
    async () => {
      const url = TEST_DATABASE_URL ?? "";
      await runMigrations(url);
      const pool = new Pool({ connectionString: url });
      try {
        const { rows } = await pool.query<{ id: string }>("INSERT INTO projects (name) VALUES ($1) RETURNING id", [
          `rename-${randomUUID()}`,
        ]);
        const projectId = (rows[0] as { id: string }).id;
        const traceId = randomUUID().replaceAll("-", "");
        const source = { traceId: "a".repeat(32), spanId: "b".repeat(16) };
        const attributes: JsonObject[] = [
          {
            [`${OLD}replay.source_trace_id`]: source.traceId,
            [`${OLD}replay.from_span_id`]: source.spanId,
            [`${OLD}truncated_fields`]: ["input"],
            "gen_ai.system": "openai",
          },
          { [`${OLD}replay.mode`]: "cached", [`${OLD}llm.service_tier`]: "priority", nested: { [`${OLD}kept`]: 1 } },
          // Keys that only look like ours.
          { [`${OLD.slice(0, -1)}r.mine`]: true, [`my.${OLD}key`]: null, [OLD.slice(0, -1)]: 1 },
          {},
          { [`${OLD}llm.speed`]: "old", "reincarn8.llm.speed": "new" },
          // Both earlier names: the later one wins.
          { "agenttrace.llm.speed": "oldest", "obsyra.llm.speed": "older" },
        ];
        const repository = createTracingRepository(pool);
        await repository.ingestSpans(
          projectId,
          attributes.map(
            (value, index): IngestSpan => ({
              traceId,
              spanId: `a00000000000000${index + 1}`,
              parentSpanId: index === 0 ? null : "a000000000000001",
              name: `span ${index + 1}`,
              kind: index === 0 ? "agent" : "llm",
              status: "ok",
              startTime: `2026-03-01T10:00:0${index}.000Z`,
              endTime: `2026-03-01T10:00:0${index}.500Z`,
              sequence: index,
              error: null,
              model: null,
              provider: null,
              inputTokens: null,
              outputTokens: null,
              costUsd: null,
              costSource: null,
              costNote: null,
              attributes: value,
            }),
          ),
        );
        // xmin changes whenever a row is written.
        const stored = async () =>
          (
            await pool.query<{ attributes: JsonObject; xmin: string }>(
              "SELECT attributes, xmin::text FROM spans WHERE project_id = $1 ORDER BY span_id",
              [projectId],
            )
          ).rows;
        const sql = migrations.map(migration).join("\n");

        const before = await stored();
        await pool.query(sql);
        const after = await stored();
        assert.deepEqual(
          after.map((row) => row.attributes),
          [
            {
              "reincarn8.replay.source_trace_id": source.traceId,
              "reincarn8.replay.from_span_id": source.spanId,
              "reincarn8.truncated_fields": ["input"],
              "gen_ai.system": "openai",
            },
            { "reincarn8.replay.mode": "cached", "reincarn8.llm.service_tier": "priority", nested: { [`${OLD}kept`]: 1 } },
            { [`${OLD.slice(0, -1)}r.mine`]: true, [`my.${OLD}key`]: null, [OLD.slice(0, -1)]: 1 },
            {},
            { "reincarn8.llm.speed": "new" },
            OLD === "agenttrace."
              ? { "reincarn8.llm.speed": "older" }
              : { "agenttrace.llm.speed": "oldest", "reincarn8.llm.speed": "older" },
          ],
        );
        assert.deepEqual(
          after.map((row, index) => row.xmin !== before[index]?.xmin),
          [true, true, false, false, true, true],
        );
        const outline = await repository.getTraceOutline(projectId, traceId);
        assert.equal(outline?.spans.find((span) => span.spanId === "a000000000000002")?.replayMode, "cached");

        await pool.query(sql);
        assert.deepEqual(await stored(), after);

        // Each payload once as an input and once as an output, the other one not recorded.
        const spanId = "a000000000000001";
        for (const { name, before: old, after: renamed } of payloads(OLD)) {
          for (const [column, other] of [
            ["input", "output"],
            ["output", "input"],
          ]) {
            await pool.query(
              `UPDATE spans SET ${column} = $3::json, ${other} = NULL WHERE project_id = $1 AND trace_id = $2 AND span_id = '${spanId}'`,
              [projectId, traceId, old],
            );
            const payload = async () =>
              (
                await pool.query<{ value: string; other: string | null; xmin: string }>(
                  `SELECT ${column}::text AS value, ${other}::text AS other, xmin::text FROM spans
                   WHERE project_id = $1 AND trace_id = $2 AND span_id = '${spanId}'`,
                  [projectId, traceId],
                )
              ).rows[0];
            const first = await payload();
            assert.equal(first?.value, old, name);
            await pool.query(sql);
            const second = await payload();
            assert.deepEqual([second?.value, second?.other], [renamed, null], `${name} (${column})`);
            assert.equal(second?.xmin !== first?.xmin, old !== renamed, `${name} (${column}): written only if needed`);
            await pool.query(sql);
            assert.deepEqual(await payload(), second, `${name} (${column}), again`);
          }
        }
      } finally {
        await pool.end();
      }
    },
  );
}

test(
  "a run recorded under the first name replays from the recording after the server applies both migrations",
  { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set" : false },
  async (t) => {
    // Its own database, so the server's migration runner can be taken back to 008.
    const admin = new Pool({ connectionString: TEST_DATABASE_URL });
    const database = `reincarn8_rename_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE DATABASE ${database}`);
    const url = new URL(TEST_DATABASE_URL ?? "");
    url.pathname = `/${database}`;
    await runMigrations(url.href);
    const pool = new Pool({ connectionString: url.href });
    const { rows } = await pool.query<{ id: string }>("INSERT INTO projects (name) VALUES ('old') RETURNING id");
    const projectId = (rows[0] as { id: string }).id;
    const tracing = { repository: createTracingRepository(pool) };
    const notUsed = () => Promise.reject(new Error("not used"));
    const server = createApp({
      v1: {
        findProjectIdByApiKey: async () => projectId,
        ingestSpans: (project, spans) => ingestSpans(project, spans, tracing),
        getCassette: (project, traceId) => getCassette(project, traceId, tracing),
        listTraces: notUsed,
        getTraceDetail: notUsed,
        getTraceOutline: notUsed,
        getSpan: notUsed,
        getDiff: notUsed,
        ingestMaxBodyBytes: 5 * 1024 * 1024,
      },
    }).listen(0, "127.0.0.1");
    t.after(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await pool.end();
      // Not WITH (FORCE): pool.end() resolves before its connections have closed,
      // and killing one then is an uncaught error. Without it PostgreSQL waits up to 5 s.
      await admin.query(`DROP DATABASE ${database}`);
      await admin.end();
    });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const connect = () => createReincarn8({ apiKey: "at_test", baseUrl, maxPayloadBytes: 1024 });

    let calls = 0;
    let traceId = "";
    const run = (r8: ReturnType<typeof connect>) => {
      const read = r8.wrap(async (text: string) => ((calls += 1), { length: text.length }), { name: "read", kind: "tool" });
      const finish = r8.wrap(async () => "done", { name: "finish", kind: "tool" });
      return r8.trace("agent", async (span) => {
        traceId = span.traceId;
        // Over maxPayloadBytes, so it is recorded as a marker.
        await read("x".repeat(5000));
        return finish();
      });
    };
    const recorder = connect();
    await run(recorder);
    await recorder.shutdown();
    const sourceTraceId = traceId;

    // Back to how the first name's server stored it.
    await pool.query(`
      UPDATE spans SET attributes = replace(attributes::text, '"reincarn8.', '"agenttrace.')::jsonb,
        input = replace(input::text, '"reincarn8.', '"agenttrace.')::json`);
    await pool.query("DELETE FROM schema_migrations WHERE version IN ($1, $2)", [TO_OBSYRA, TO_REINCARN8]);
    const marked = async (name: string) =>
      (await pool.query("SELECT 1 FROM spans WHERE input::text LIKE $1", [`%"${name}.truncated"%`])).rowCount;
    assert.equal(await marked("agenttrace"), 1);

    await runMigrations(url.href);
    assert.deepEqual([await marked("agenttrace"), await marked("obsyra"), await marked("reincarn8")], [0, 0, 1]);

    const finishId = (
      await pool.query<{ span_id: string }>("SELECT span_id FROM spans WHERE name = 'finish'")
    ).rows[0]?.span_id;
    const replayer = connect();
    calls = 0;
    const result = await replayer.replay({ sourceTraceId, fromSpanId: finishId ?? "" }, () => run(replayer));
    await replayer.shutdown();
    assert.deepEqual(result.divergences, []);
    assert.equal(calls, 0, "the tool call was served from the recording");
    assert.deepEqual(
      result.steps.map((step) => [step.name, step.mode]),
      [
        ["agent", "live"],
        ["read", "cached"],
        ["finish", "live"],
      ],
    );
  },
);
