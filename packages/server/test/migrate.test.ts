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

test("migration 004 drops the legacy run tables, node_results before runs, and 001 still creates them", () => {
  const migrations = loadMigrationFiles();
  const versions = migrations.map((migration) => migration.version);
  assert.ok(versions.indexOf("004_drop_legacy_run_tables.sql") > versions.indexOf("003_add_span_sequence.sql"));

  const read = (version: string): string => {
    const migration = migrations.find((candidate) => candidate.version === version);
    assert.ok(migration, version);
    return fs.readFileSync(migration.filePath, "utf8");
  };
  const drop = read("004_drop_legacy_run_tables.sql");
  const dropNodeResults = drop.indexOf("DROP TABLE IF EXISTS node_results;");
  const dropRuns = drop.indexOf("DROP TABLE IF EXISTS runs;");
  assert.ok(dropNodeResults !== -1 && dropRuns !== -1, drop);
  assert.ok(dropNodeResults < dropRuns, "node_results references runs, so it is dropped first");

  // Applied migrations are never edited: a database migrated before Phase 4
  // has 001 recorded as applied, and 004 removes what it created.
  assert.match(read("001_create_execution_tables.sql"), /CREATE TABLE runs \(/);
});

test("the server reads the .env at the repository root, next to .env.example", () => {
  assert.equal(path.basename(ROOT_ENV_FILE), ".env");
  assert.ok(fs.existsSync(path.join(path.dirname(ROOT_ENV_FILE), ".env.example")));
  assert.ok(fs.existsSync(path.join(path.dirname(ROOT_ENV_FILE), "packages", "server")));
});
