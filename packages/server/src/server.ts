import "./config/env";

import { createApp } from "./app";
import { parseIngestMaxBodyBytes } from "./config/limits";
import { findProjectIdByApiKey } from "./modules/auth/api-keys.service";
import { createDefaultNodeTypeRegistry } from "./modules/nodes/builtins";
import {
  executeAndPersistRun,
  getRun,
  listRuns,
  rerunFromNode,
} from "./modules/runs/runs.service";
import {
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
    runs: {
      executeAndPersistRun,
      rerunFromNode,
      getRun,
      listRuns,
      nodeTypes: createDefaultNodeTypeRegistry(),
    },
    v1: {
      findProjectIdByApiKey: (key) => findProjectIdByApiKey(key),
      ingestSpans: (projectId, spans) => ingestSpans(projectId, spans),
      listTraces: (projectId, query) => listTraces(projectId, query),
      getTraceDetail: (projectId, traceId) => getTraceDetail(projectId, traceId),
      getTraceOutline: (projectId, traceId) => getTraceOutline(projectId, traceId),
      getSpan: (projectId, traceId, spanId) => getSpan(projectId, traceId, spanId),
      ingestMaxBodyBytes,
    },
    ui: ui.built ? { dir: ui.dir } : undefined,
  });

  app.listen(port, () => {
    console.log(
      ui.built
        ? `AgentTrace listening on http://localhost:${port} (UI and API)`
        : `AgentTrace API listening on port ${port}`,
    );
  });
}

startServer();
