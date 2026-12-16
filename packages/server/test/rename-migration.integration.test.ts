import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { Pool } from "pg";

import { runMigrations } from "../src/config/migrate";
import { createTracingRepository } from "../src/modules/tracing/tracing.repo";
import type { IngestSpan } from "../src/modules/tracing/types";
import type { JsonObject } from "../src/shared/json";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || undefined;
const MIGRATION = path.join(__dirname, "..", "migrations", "009_rename_attribute_keys.sql");
/** The prefix before the rename. */
const OLD = "agenttrace.";

/** Payloads before and after, as stored text: the order of the keys is part of a recording. */
const PAYLOADS: ReadonlyArray<{ name: string; before: string; after: string }> = [
  {
    name: "an oversized value",
    before: `{"${OLD}truncated":true,"limitBytes":1024,"sha256":"ab","preview":"{\\"${OLD}truncated\\":1…"}`,
    after: `{"obsyra.truncated":true,"limitBytes":1024,"sha256":"ab","preview":"{\\"${OLD}truncated\\":1…"}`,
  },
  {
    name: "streamed tool inputs, nested, with their keys in recorded order",
    before: `{"zebra":1,"content":[{"type":"tool_use","${OLD}input_json":"{}","a":1},{"${OLD}input_json":"[]"}]}`,
    after: `{"zebra":1,"content":[{"type":"tool_use","obsyra.input_json":"{}","a":1},{"obsyra.input_json":"[]"}]}`,
  },
  {
    name: "binary data, spaced as JSONB wrote it before migration 006",
    before: `{"file": {"sha256": "cd", "${OLD}bytes" : 3}}`,
    after: `{"file": {"sha256": "cd", "obsyra.bytes" : 3}}`,
  },
  {
    name: "other keys, and the words in a string, stay",
    before: `{"${OLD}mine":1,"text":"${OLD}bytes","list":["${OLD}truncated"],"quoted":"\\"${OLD}bytes\\": 1"}`,
    after: `{"${OLD}mine":1,"text":"${OLD}bytes","list":["${OLD}truncated"],"quoted":"\\"${OLD}bytes\\": 1"}`,
  },
];

test(
  "migration 009 renames stored keys, leaves other spans alone, and changes nothing the second time",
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
        { "agenttracer.mine": true, "my.agenttrace.key": null },
        {},
        { [`${OLD}llm.speed`]: "old", "obsyra.llm.speed": "new" },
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
      const sql = fs.readFileSync(MIGRATION, "utf8");

      const before = await stored();
      await pool.query(sql);
      const after = await stored();
      assert.deepEqual(
        after.map((row) => row.attributes),
        [
          {
            "obsyra.replay.source_trace_id": source.traceId,
            "obsyra.replay.from_span_id": source.spanId,
            "obsyra.truncated_fields": ["input"],
            "gen_ai.system": "openai",
          },
          { "obsyra.replay.mode": "cached", "obsyra.llm.service_tier": "priority", nested: { [`${OLD}kept`]: 1 } },
          { "agenttracer.mine": true, "my.agenttrace.key": null },
          {},
          { "obsyra.llm.speed": "new" },
        ],
      );
      assert.deepEqual(
        after.map((row, index) => row.xmin !== before[index]?.xmin),
        [true, true, false, false, true],
      );
      const outline = await repository.getTraceOutline(projectId, traceId);
      assert.equal(outline?.spans.find((span) => span.spanId === "a000000000000002")?.replayMode, "cached");

      await pool.query(sql);
      assert.deepEqual(await stored(), after);

      // Each payload once as an input and once as an output, the other one not recorded.
      const spanId = "a000000000000001";
      for (const { name, before: old, after: renamed } of PAYLOADS) {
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
