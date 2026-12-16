import "./config/env";

import type { AddressInfo } from "node:net";

import { createApp } from "./app";
import { checkDatabaseConnection, pool } from "./config/db";
import { parseIngestMaxBodyBytes } from "./config/limits";
import { runMigrations } from "./config/migrate";
import { findProjectIdByApiKey } from "./modules/auth/api-keys.service";
import { describePricing, loadPricing, type Pricing } from "./modules/pricing/pricing.config";
import { parseRetentionDays, startRetention } from "./modules/retention/retention";
import { createTracingRepository } from "./modules/tracing/tracing.repo";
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
/** This machine only. The Docker image sets HOST=0.0.0.0. */
const DEFAULT_HOST = "127.0.0.1";

/** The address to listen on, from HOST. */
function getHost(): string {
  return process.env.HOST?.trim() || DEFAULT_HOST;
}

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

/** The address the server got, as a URL, and who can reach it when that is everyone. */
function describeAddress({ address, family, port }: AddressInfo): string {
  const url = `http://${family === "IPv6" ? `[${address}]` : address}:${port}`;
  return address === "0.0.0.0" || address === "::" ? `${url}, on every network interface` : url;
}

function describeListenError(error: NodeJS.ErrnoException, host: string, port: number): string {
  switch (error.code) {
    case "EADDRINUSE":
      return `port ${port} is already in use. Stop the program that uses it, or set PORT to another port.`;
    case "EADDRNOTAVAIL":
    case "ENOTFOUND":
      return `HOST=${host} is not an address of this machine. Unset it, or set it to 127.0.0.1 or 0.0.0.0.`;
    default:
      return error.message;
  }
}

interface ServerConfig {
  host: string;
  port: number;
  ingestMaxBodyBytes: number;
  pricing: Pricing;
  /** Days to keep traces, or null to keep them forever. */
  retentionDays: number | null;
}

/**
 * Every setting read from the environment, checked before anything else
 * runs. REINCARN8_ESTIMATE_COSTS, REINCARN8_PRICES_FILE and
 * REINCARN8_RETENTION_DAYS included: a mistake in any of them throws,
 * with a message saying what is wrong.
 */
function loadConfig(): ServerConfig {
  return {
    host: getHost(),
    port: getPort(),
    ingestMaxBodyBytes: parseIngestMaxBodyBytes(process.env.INGEST_MAX_BODY_BYTES),
    pricing: loadPricing(process.env),
    retentionDays: parseRetentionDays(process.env.REINCARN8_RETENTION_DAYS),
  };
}

function startServer({ host, port, ingestMaxBodyBytes, pricing, retentionDays }: ServerConfig): void {
  console.log(describePricing(pricing));
  if (retentionDays !== null) {
    console.log(
      `Retention: traces that started more than ${retentionDays} day${retentionDays === 1 ? "" : "s"} ago are deleted hourly, first a minute after start.`,
    );
  }
  const tracing = {
    repository: createTracingRepository(pool),
    estimateCosts: pricing.estimateCosts,
  };
  const ui = findUiDir();
  if (!ui.built) {
    console.log(
      `The web UI is not built (no index.html in ${ui.dir}), so only the API is served. Run npm run build to add it.`,
    );
  }

  // The real PostgreSQL repositories; API keys use their service's default.
  const app = createApp({
    v1: {
      findProjectIdByApiKey: (key) => findProjectIdByApiKey(key),
      ingestSpans: (projectId, spans) => ingestSpans(projectId, spans, tracing),
      listTraces: (projectId, query) => listTraces(projectId, query, tracing),
      getTraceDetail: (projectId, traceId) => getTraceDetail(projectId, traceId, tracing),
      getTraceOutline: (projectId, traceId) => getTraceOutline(projectId, traceId, tracing),
      getSpan: (projectId, traceId, spanId) => getSpan(projectId, traceId, spanId, tracing),
      getCassette: (projectId, traceId) => getCassette(projectId, traceId, tracing),
      getDiff: (projectId, base, head) => getDiff(projectId, base, head, tracing),
      pricing: pricing.info,
      ingestMaxBodyBytes,
    },
    ui: ui.built ? { dir: ui.dir } : undefined,
    health: { ping: checkDatabaseConnection },
  });

  // Express calls this on failure too, with the error.
  const server = app.listen(port, host, (error?: NodeJS.ErrnoException) => {
    if (error !== undefined) {
      console.error(`Reincarn8 did not start: ${describeListenError(error, host, port)}`);
      process.exitCode = 1;
      return;
    }
    if (retentionDays !== null) {
      startRetention({ pool, days: retentionDays });
    }
    const address = describeAddress(server.address() as AddressInfo);
    console.log(`Reincarn8 listening on ${address} (${ui.built ? "UI and API" : "API only"})`);
  });
}

/**
 * With MIGRATE_ON_START=1, applies pending migrations first, and does not
 * start at all if they fail: a server on a schema it does not expect would
 * fail later and less clearly. Migrations take an advisory lock, so
 * several replicas starting at once apply each migration once.
 */
async function main(): Promise<void> {
  let config: ServerConfig;
  try {
    config = loadConfig();
  } catch (error) {
    console.error(`Reincarn8 did not start: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }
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
  startServer(config);
}

void main();
