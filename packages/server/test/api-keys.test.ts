import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  generateApiKey,
  hashApiKey,
  isWellFormedApiKey,
  parseBearerToken,
} from "../src/modules/auth/api-keys";
import type { ApiKeysRepository, NewApiKey } from "../src/modules/auth/api-keys.repo";
import {
  createApiKeyForProject,
  findProjectIdByApiKey,
} from "../src/modules/auth/api-keys.service";
import { ValidationError } from "../src/shared/errors";

function fakeKeysRepository(projectIdByHash: Record<string, string> = {}): ApiKeysRepository & {
  created: Array<{ projectName: string; key: NewApiKey }>;
  lookups: string[];
} {
  const created: Array<{ projectName: string; key: NewApiKey }> = [];
  const lookups: string[] = [];

  return {
    created,
    lookups,
    async findProjectIdByKeyHash(keyHash) {
      lookups.push(keyHash);
      return projectIdByHash[keyHash] ?? null;
    },
    async createApiKey(projectName, key) {
      created.push({ projectName, key });
      return { projectId: "11111111-1111-4111-8111-111111111111", projectCreated: true };
    },
  };
}

// ---------------------------------------------------------------------
// Generation and hashing
// ---------------------------------------------------------------------

test("a generated key is at_ plus 32 random bytes as base64url, with its hash and prefix", () => {
  const generated = generateApiKey((size) => Buffer.alloc(size, 0xfb));

  assert.equal(generated.key, `at_${Buffer.alloc(32, 0xfb).toString("base64url")}`);
  assert.equal(generated.key.length, 46);
  assert.equal(generated.keyHash, createHash("sha256").update(generated.key).digest("hex"));
  assert.equal(generated.keyPrefix, generated.key.slice(0, 11));
  assert.equal(isWellFormedApiKey(generated.key), true);
});

test("generated keys are random", () => {
  const keys = new Set(Array.from({ length: 50 }, () => generateApiKey().key));

  assert.equal(keys.size, 50);
  for (const key of keys) {
    assert.equal(isWellFormedApiKey(key), true, key);
  }
});

test("hashApiKey is plain SHA-256 hex", () => {
  assert.equal(
    hashApiKey("abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});

test("isWellFormedApiKey rejects other prefixes, lengths and characters", () => {
  const body = "A".repeat(43);

  assert.equal(isWellFormedApiKey(`at_${body}`), true);
  for (const value of [`ak_${body}`, `at_${body}A`, `at_${"A".repeat(42)}`, `at_${"+".repeat(43)}`, ""]) {
    assert.equal(isWellFormedApiKey(value), false, value);
  }
});

test("parseBearerToken reads the token from a Bearer header only", () => {
  assert.equal(parseBearerToken("Bearer at_abc"), "at_abc");
  assert.equal(parseBearerToken("bearer   at_abc "), "at_abc");
  for (const header of [undefined, "", "Bearer", "Bearer ", "Basic at_abc", "Bearer a b"]) {
    assert.equal(parseBearerToken(header), null, String(header));
  }
});

// ---------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------

test("createApiKeyForProject stores only the hash and prefix, and returns the key once", async () => {
  const repository = fakeKeysRepository();
  const generated = generateApiKey();

  const issued = await createApiKeyForProject("  my agent  ", {
    repository,
    generateKey: () => generated,
  });

  assert.deepEqual(issued, {
    key: generated.key,
    keyPrefix: generated.keyPrefix,
    projectId: "11111111-1111-4111-8111-111111111111",
    projectCreated: true,
  });
  assert.deepEqual(repository.created, [
    { projectName: "my agent", key: { keyHash: generated.keyHash, keyPrefix: generated.keyPrefix } },
  ]);
  assert.equal(JSON.stringify(repository.created).includes(generated.key), false);
});

test("createApiKeyForProject rejects an empty project name", async () => {
  const repository = fakeKeysRepository();

  await assert.rejects(
    () => createApiKeyForProject("   ", { repository, generateKey: () => generateApiKey() }),
    (error: unknown) => error instanceof ValidationError,
  );
  assert.equal(repository.created.length, 0);
});

test("findProjectIdByApiKey looks a well-formed key up by its hash", async () => {
  const { key, keyHash } = generateApiKey();
  const repository = fakeKeysRepository({ [keyHash]: "project-a" });

  assert.equal(await findProjectIdByApiKey(key, { repository }), "project-a");
  assert.equal(await findProjectIdByApiKey(generateApiKey().key, { repository }), null);
  assert.deepEqual(repository.lookups.slice(0, 1), [keyHash]);
});

test("findProjectIdByApiKey skips the lookup for a malformed key", async () => {
  const repository = fakeKeysRepository();

  assert.equal(await findProjectIdByApiKey("not-a-key", { repository }), null);
  assert.deepEqual(repository.lookups, []);
});
