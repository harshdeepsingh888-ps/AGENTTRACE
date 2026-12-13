import "./config/env";

import { createApp } from "./app";
import { checkDatabaseConnection } from "./config/db";
import { parseIngestMaxBodyBytes } from "./config/limits";
import { runMigrations } from "./config/migrate";
import { findProjectIdByApiKey } from "./modules/auth/api-keys.service";
import {
  getCassette,
  getDiff,
  getSpan,
  getTraceDetail,
  getTraceOutline,
  ingestSpans,
  listTraces,
} from "./modules/tracing/tracing.service";
import { findUiDir } from "./web/web-ui";

const DEFAULT_PORT = 4000;

function getPort(): number {
  const configuredPort = process.env.PORT;

  if (configuredPort === undefined) {
    return DEFAULT_PORT;
  }

  const port = Number(configuredPort);

  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid PORT value: ${configuredPort}`);
  }

  return port;
}

function startServer(): void {
  const port = getPort();
  const ingestMaxBodyBytes = parseIngestMaxBodyBytes(process.env.INGEST_MAX_BODY_BYTES);
  const ui = findUiDir();
  if (!ui.built) {
    console.log(
      `The web UI is not built (no index.html in ${ui.dir}), so only the API is served. Run npm run build to add it.`,
    );
  }

  // The service functions are called without their `deps` argument, so
  // they use their defaults: the real PostgreSQL repositories.
  const app = createApp({
    v1: {
      findProjectIdByApiKey: (key) => findProjectIdByApiKey(key),
      ingestSpans: (projectId, spans) => ingestSpans(projectId, spans),
      listTraces: (projectId, query) => listTraces(projectId, query),
      getTraceDetail: (projectId, traceId) => getTraceDetail(projectId, traceId),
      getTraceOutline: (projectId, traceId) => getTraceOutline(projectId, traceId),
      getSpan: (projectId, traceId, spanId) => getSpan(projectId, traceId, spanId),
      getCassette: (projectId, traceId) => getCassette(projectId, traceId),
      getDiff: (projectId, base, head) => getDiff(projectId, base, head),
      ingestMaxBodyBytes,
    },
    ui: ui.built ? { dir: ui.dir } : undefined,
    health: { ping: checkDatabaseConnection },
  });

  app.listen(port, () => {
    console.log(
      ui.built
        ? `AgentTrace listening on http://localhost:${port} (UI and API)`
        : `AgentTrace API listening on port ${port}`,
    );
  });
}

/**
 * With MIGRATE_ON_START=1, applies pending migrations first, and does not
 * start at all if they fail: a server on a schema it does not expect would
 * fail later and less clearly. Migrations take an advisory lock, so
 * several replicas starting at once apply each migration once.
 */
async function main(): Promise<void> {
  if (process.env.MIGRATE_ON_START === "1") {
    try {
      const applied = await runMigrations();
      console.log(
        applied.length === 0
          ? "MIGRATE_ON_START: no pending migrations."
          : `MIGRATE_ON_START: applied ${applied.length} migration(s): ${applied.join(", ")}`,
      );
    } catch (error) {
      console.error(
        `MIGRATE_ON_START: the migrations failed, so the server does not start: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exitCode = 1;
      return;
    }
  }
  startServer();
}

void main();
