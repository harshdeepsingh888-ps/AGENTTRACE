import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import { Pool } from "pg";

import { createApp } from "../../../packages/server/src/app";
import { DEFAULT_INGEST_MAX_BODY_BYTES } from "../../../packages/server/src/config/limits";
import { runMigrations } from "../../../packages/server/src/config/migrate";
import { generateApiKey } from "../../../packages/server/src/modules/auth/api-keys";
import { createApiKeysRepository } from "../../../packages/server/src/modules/auth/api-keys.repo";
import { findProjectIdByApiKey } from "../../../packages/server/src/modules/auth/api-keys.service";
import { createTracingRepository } from "../../../packages/server/src/modules/tracing/tracing.repo";
import {
  getCassette,
  getDiff,
  getSpan,
  getTraceDetail,
  getTraceOutline,
  ingestSpans,
  listTraces,
} from "../../../packages/server/src/modules/tracing/tracing.service";

/**
 * The end-to-end tests run only when TEST_DATABASE_URL is set; every
 * repository is built on a pool for that database, so nothing reaches
 * DATABASE_URL.
 */
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || undefined;
export const SKIP_REASON =
  "TEST_DATABASE_URL is not set: skipping the end-to-end test " +
  "(set it to a disposable database to run it)";

export interface TestServer {
  baseUrl: string;
  /** A key for a project of this server's own. */
  apiKey: string;
  /** GET a JSON API path with the key; fails the test on any other status than 200. */
  getJson<T>(path: string): Promise<T>;
  close(): Promise<void>;
}

/** The server app in this process, over real HTTP, on PostgreSQL. */
export async function startTestServer(databaseUrl: string): Promise<TestServer> {
  await runMigrations(databaseUrl);
  const pool = new Pool({ connectionString: databaseUrl });
  const tracing = { repository: createTracingRepository(pool) };
  const apiKeys = { repository: createApiKeysRepository(pool) };

  const generated = generateApiKey();
  await apiKeys.repository.createApiKey(`e2e-${randomUUID()}`, {
    keyHash: generated.keyHash,
    keyPrefix: generated.keyPrefix,
  });
  const apiKey = generated.key;

  const app = createApp({
    v1: {
      findProjectIdByApiKey: (key) => findProjectIdByApiKey(key, apiKeys),
      ingestSpans: (projectId, spans) => ingestSpans(projectId, spans, tracing),
      listTraces: (projectId, query) => listTraces(projectId, query, tracing),
      getTraceDetail: (projectId, traceId) => getTraceDetail(projectId, traceId, tracing),
      getTraceOutline: (projectId, traceId) => getTraceOutline(projectId, traceId, tracing),
      getSpan: (projectId, traceId, spanId) => getSpan(projectId, traceId, spanId, tracing),
      getCassette: (projectId, traceId) => getCassette(projectId, traceId, tracing),
      getDiff: (projectId, base, head) => getDiff(projectId, base, head, tracing),
      ingestMaxBodyBytes: DEFAULT_INGEST_MAX_BODY_BYTES,
    },
  });
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    baseUrl,
    apiKey,
    async getJson<T>(path: string): Promise<T> {
      const response = await fetch(`${baseUrl}${path}`, { headers: { Authorization: `Bearer ${apiKey}` } });
      if (response.status !== 200) {
        throw new Error(`GET ${path} answered ${response.status}: ${await response.text()}`);
      }
      return (await response.json()) as T;
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pool.end();
    },
  };
}
