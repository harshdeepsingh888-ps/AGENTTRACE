import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { ROOT_ENV_FILE } from "../src/config/env";
import {
  getPendingMigrationVersions,
  loadMigrationFiles,
  MIGRATIONS_DIR,
  selectMigrationFileNames,
} from "../src/config/migrate";

test("selectMigrationFileNames keeps only .sql files, sorted", () => {
  const fileNames = [
    "002_add_something.sql",
    "readme.md",
    "001_create_execution_tables.sql",
    ".gitkeep",
  ];

  assert.deepEqual(selectMigrationFileNames(fileNames), [
    "001_create_execution_tables.sql",
    "002_add_something.sql",
  ]);
});

test("getPendingMigrationVersions excludes already-applied versions", () => {
  const all = ["001_create_execution_tables.sql", "002_add_something.sql"];
  const applied = new Set(["001_create_execution_tables.sql"]);

  assert.deepEqual(getPendingMigrationVersions(all, applied), [
    "002_add_something.sql",
  ]);
});

test("getPendingMigrationVersions returns everything when nothing is applied", () => {
  const all = ["001_create_execution_tables.sql"];

  assert.deepEqual(getPendingMigrationVersions(all, new Set()), all);
});

test("getPendingMigrationVersions returns nothing when everything is applied", () => {
  const all = ["001_create_execution_tables.sql"];

  assert.deepEqual(
    getPendingMigrationVersions(all, new Set(all)),
    [],
  );
});

test("the migration runner finds packages/server/migrations after the move", () => {
  assert.equal(path.basename(MIGRATIONS_DIR), "migrations");
  assert.equal(path.basename(path.dirname(MIGRATIONS_DIR)), "server");

  const versions = loadMigrationFiles().map((migration) => migration.version);
  assert.ok(versions.includes("001_create_execution_tables.sql"));
  assert.ok(versions.includes("002_create_tracing_tables.sql"));
  for (const migration of loadMigrationFiles()) {
    assert.ok(fs.existsSync(migration.filePath), migration.filePath);
  }
});

test("the server reads the .env at the repository root, next to .env.example", () => {
  assert.equal(path.basename(ROOT_ENV_FILE), ".env");
  assert.ok(fs.existsSync(path.join(path.dirname(ROOT_ENV_FILE), ".env.example")));
  assert.ok(fs.existsSync(path.join(path.dirname(ROOT_ENV_FILE), "packages", "server")));
});
