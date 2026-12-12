import "dotenv/config";

import { createApp } from "./app";
import { createDefaultNodeTypeRegistry } from "./modules/nodes/builtins";
import {
  executeAndPersistRun,
  getRun,
  listRuns,
  rerunFromNode,
} from "./modules/runs/runs.service";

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

  // The service functions are called without their `deps` argument, so
  // they use their defaults: the real PostgreSQL repository and executors.
  const app = createApp({
    runs: {
      executeAndPersistRun,
      rerunFromNode,
      getRun,
      listRuns,
      nodeTypes: createDefaultNodeTypeRegistry(),
    },
  });

  app.listen(port, () => {
    console.log(`AgentTrace API listening on port ${port}`);
  });
}

startServer();
