import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import test from "node:test";

import { Pool } from "pg";

import { runMigrations } from "../src/config/migrate";
import { generateApiKey } from "../src/modules/auth/api-keys";
import { createApiKeysRepository } from "../src/modules/auth/api-keys.repo";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || undefined;

async function revoke(...args: string[]): Promise<{ code: number | null; output: string }> {
  const child = spawn(process.execPath, ["--import", "tsx", path.join("src", "scripts", "revoke-key.ts"), ...args], {
    env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL },
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, output: output.trim() };
}

test(
  "npm run keys:revoke revokes one key by its prefix, and several only with --all",
  { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set" : false, timeout: 60_000 },
  async (t) => {
    await runMigrations(TEST_DATABASE_URL ?? "");
    const pool = new Pool({ connectionString: TEST_DATABASE_URL });
    const keys = createApiKeysRepository(pool);
    const projects = [`revoke-a-${randomUUID()}`, `revoke-b-${randomUUID()}`] as const;
    t.after(async () => {
      await pool.query("DELETE FROM projects WHERE name = ANY($1)", [projects]);
      await pool.end();
    });
    const active = async (key: { keyHash: string }) => (await keys.findProjectIdByKeyHash(key.keyHash)) !== null;

    const [one, other] = [generateApiKey(), generateApiKey()];
    await keys.createApiKey(projects[0], one);
    await keys.createApiKey(projects[0], other);

    assert.deepEqual(await revoke("--prefix", one.keyPrefix), {
      code: 0,
      output: `Revoked the key ${one.keyPrefix} of project "${projects[0]}".`,
    });
    assert.deepEqual([await active(one), await active(other)], [false, true]);
    assert.deepEqual(await revoke("--prefix", one.keyPrefix), { code: 1, output: `The key ${one.keyPrefix} was already revoked.` });
    const unknown = generateApiKey().keyPrefix;
    assert.deepEqual(await revoke("--prefix", unknown), { code: 1, output: `No key has the prefix ${unknown}.` });

    // A whole key is refused, and not printed back, wherever it was typed.
    for (const args of [
      ["--prefix", other.key],
      [other.key],
      ["--prefix", other.keyPrefix, other.key],
      ["--key", other.key],
      [`--${other.key}`],
      [`--all=${other.key}`],
    ]) {
      const whole = await revoke(...args);
      const shape = args.join(" ").replaceAll(other.key, "<key>");
      assert.equal(whole.code, 1, shape);
      assert.match(whole.output, /^--prefix takes the first 11 characters of the key[^]*Usage: npm run keys:revoke/, shape);
      assert.equal(whole.output.includes(other.key), false, shape);
    }
    for (const args of [[], ["--prefix", "at_%"], ["--prefix", ""]]) {
      assert.equal((await revoke(...args)).code, 1, args.join(" "));
    }
    assert.equal(await active(other), true);

    // Two projects' keys with one prefix.
    const twins = [generateApiKey(), generateApiKey()] as const;
    const shared = twins[0].keyPrefix;
    await keys.createApiKey(projects[0], twins[0]);
    await keys.createApiKey(projects[1], { ...twins[1], keyPrefix: shared });
    const refused = await revoke("--prefix", shared);
    assert.deepEqual(refused, {
      code: 1,
      output: `2 active keys have the prefix ${shared}. None was revoked; add --all to revoke them all.`,
    });
    assert.deepEqual([await active(twins[0]), await active(twins[1])], [true, true]);
    const both = await revoke("--prefix", shared, "--all");
    assert.equal(both.code, 0);
    assert.deepEqual(
      both.output.split(/\r?\n/),
      projects.map((name) => `Revoked the key ${shared} of project "${name}".`),
    );
    assert.deepEqual([await active(twins[0]), await active(twins[1]), await active(other)], [false, false, true]);
  },
);
