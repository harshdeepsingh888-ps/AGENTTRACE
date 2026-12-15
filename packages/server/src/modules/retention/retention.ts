import { setTimeout as sleep } from "node:timers/promises";

import type { Pool, PoolClient } from "pg";

import { TRACE_LOCK_NAMESPACE } from "../tracing/tracing.repo";

/**
 * Trace retention: deleting traces, with their spans, that started before
 * a cutoff. AGENTTRACE_RETENTION_DAYS runs it hourly in the server, and
 * npm run traces:prune runs it once. See docs/SELF_HOSTING.md.
 */

/** The most days either setting takes: a century. */
export const MAX_RETENTION_DAYS = 36_500;
/** Traces deleted per transaction, so no lock is held for long. */
export const RETENTION_BATCH_TRACES = 500;
/**
 * After each batch the sweep rests this many times as long as the batch
 * took. A batch competes with ingestion for the disk (it reads the spans'
 * pages and writes WAL), not for locks. Measured on a large sweep, the rest
 * keeps the usual ingest time close to what it is without a sweep; it does
 * not shorten the slowest ones, and the sweep takes 2 to 4 times as long.
 */
export const RETENTION_REST_RATIO = 1;
/** The longest rest between two batches. */
const MAX_REST_MS = 5_000;
/** The first sweep runs this long after the server starts... */
export const RETENTION_FIRST_SWEEP_MS = 60_000;
/** ...and then this often. */
export const RETENTION_INTERVAL_MS = 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A whole number of days from `min` to MAX_RETENTION_DAYS. A bad value
 * throws, naming the setting, rather than falling back to a default.
 */
export function parseDays(value: string, name: string, min: number): number {
  const text = value.trim();
  const days = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(days) || days < min || days > MAX_RETENTION_DAYS) {
    throw new Error(`Invalid ${name} value: ${value} (expected a whole number of days from ${min} to ${MAX_RETENTION_DAYS})`);
  }
  return days;
}

/**
 * Reads AGENTTRACE_RETENTION_DAYS: null (keep traces forever) when unset,
 * empty or 0, otherwise the number of days to keep.
 */
export function parseRetentionDays(value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") {
    return null;
  }
  const days = parseDays(value, "AGENTTRACE_RETENTION_DAYS", 0);
  return days === 0 ? null : days;
}

/** The start time before which traces are deleted: `days` before `now`. */
export function retentionCutoff(days: number, now: Date): Date {
  return new Date(now.getTime() - days * DAY_MS);
}

export interface PruneOptions {
  /** Traces that started before this are deleted. */
  cutoff: Date;
  /** Only this project's traces; every project's when absent. */
  projectId?: string | undefined;
  /** Traces per transaction. */
  batchSize?: number | undefined;
  /** How long to rest after a batch, as a multiple of the time it took; 0 for no rest. */
  restRatio?: number | undefined;
}

export interface PruneResult {
  traces: number;
  spans: number;
  /**
   * Traces left alone because a batch of spans was being written to them
   * at that moment; the next sweep deletes them.
   */
  busy: number;
  durationMs: number;
}

const PROJECT_IDS_SQL = `SELECT id FROM projects ORDER BY id`;

/**
 * One batch of a project's expired traces, oldest first: a backward walk
 * of traces_project_started_idx, so no index on started_at alone is
 * needed. Each trace's ingest lock (see LOCK_TRACES_SQL) is tried, never
 * waited for: a trace a batch of spans is being written to right now is
 * skipped, so the sweep never blocks ingestion, and ingestion waits on the
 * sweep only for a trace in the batch being deleted.
 *
 * The lock is tried outside the LIMIT subquery, so it is tried only for
 * the rows the subquery returns.
 */
const PICK_BATCH_SQL = `
  SELECT c.trace_id, pg_try_advisory_xact_lock($4::int4, hashtext($1::uuid::text || '/' || c.trace_id)) AS locked
  FROM (
    SELECT trace_id
    FROM traces
    WHERE project_id = $1::uuid AND started_at < $2
    ORDER BY started_at, trace_id
    LIMIT $3
  ) AS c`;

/**
 * Checks started_at again now that the locks are held: since the batch was
 * picked, another server's sweep may have deleted a trace and a late span
 * started it again.
 */
const DELETE_TRACES_SQL = `
  DELETE FROM traces
  WHERE project_id = $1::uuid AND trace_id = ANY($2::text[]) AND started_at < $3
  RETURNING trace_id`;
const DELETE_SPANS_SQL = `DELETE FROM spans WHERE project_id = $1::uuid AND trace_id = ANY($2::text[])`;

/** What pruneTraces would delete: traces, and their spans by the summaries' span_count. */
const COUNT_EXPIRED_SQL = `
  SELECT count(*)::bigint AS traces, COALESCE(sum(span_count), 0)::bigint AS spans
  FROM traces
  WHERE started_at < $1 AND ($2::uuid IS NULL OR project_id = $2::uuid)`;

/** Runs `work` in a transaction, on a connection it gives back afterwards. */
async function inTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  // A connection that drops fails its query and also emits "error", which
  // would end the process if nothing listened. The failed query is enough.
  const ignore = () => undefined;
  client.on("error", ignore);
  let brokenConnection: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      // In an unknown state: release() destroys it instead of reusing it.
      brokenConnection = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
    }
    throw error;
  } finally {
    client.release(brokenConnection);
    client.off("error", ignore);
  }
}

/**
 * Deletes the traces that started before the cutoff, with their spans,
 * project by project and at most `batchSize` traces per transaction. A
 * span that arrives for a deleted trace later starts it again, as a trace
 * of that one span.
 */
export async function pruneTraces(pool: Pool, options: PruneOptions): Promise<PruneResult> {
  const started = performance.now();
  const batchSize = options.batchSize ?? RETENTION_BATCH_TRACES;
  const restRatio = options.restRatio ?? RETENTION_REST_RATIO;
  const projectIds =
    options.projectId === undefined
      ? (await pool.query<{ id: string }>(PROJECT_IDS_SQL)).rows.map((row) => row.id)
      : [options.projectId];
  const result = { traces: 0, spans: 0, busy: 0 };
  for (const projectId of projectIds) {
    const busy = new Set<string>();
    for (;;) {
      const batchStarted = performance.now();
      const batch = await inTransaction(pool, async (client) => {
        const picked = await client.query<{ trace_id: string; locked: boolean }>(PICK_BATCH_SQL, [
          projectId,
          options.cutoff,
          batchSize,
          TRACE_LOCK_NAMESPACE,
        ]);
        const free: string[] = [];
        for (const row of picked.rows) {
          if (row.locked) {
            free.push(row.trace_id);
          } else {
            busy.add(row.trace_id);
          }
        }
        if (free.length === 0) {
          return { picked: picked.rows.length, traces: 0, spans: 0 };
        }
        const traces = await client.query<{ trace_id: string }>(DELETE_TRACES_SQL, [projectId, free, options.cutoff]);
        for (const row of traces.rows) {
          // Busy in an earlier batch, free in this one.
          busy.delete(row.trace_id);
        }
        const spans = await client.query(DELETE_SPANS_SQL, [projectId, traces.rows.map((row) => row.trace_id)]);
        return { picked: picked.rows.length, traces: traces.rows.length, spans: spans.rowCount ?? 0 };
      });
      result.traces += batch.traces;
      result.spans += batch.spans;
      // Done with this project when the batch was not full, or nothing in it
      // could be deleted: the busy traces wait for the next sweep.
      if (batch.picked < batchSize || batch.traces === 0) {
        break;
      }
      if (restRatio > 0) {
        await sleep(Math.min((performance.now() - batchStarted) * restRatio, MAX_REST_MS));
      }
    }
    result.busy += busy.size;
  }
  return { ...result, durationMs: performance.now() - started };
}

/** What pruneTraces would delete now, without deleting anything. */
export async function countExpiredTraces(
  pool: Pool,
  options: Pick<PruneOptions, "cutoff" | "projectId">,
): Promise<{ traces: number; spans: number }> {
  const { rows } = await pool.query<{ traces: string; spans: string }>(COUNT_EXPIRED_SQL, [
    options.cutoff,
    options.projectId ?? null,
  ]);
  return { traces: Number(rows[0]?.traces ?? 0), spans: Number(rows[0]?.spans ?? 0) };
}

function count(value: number, one: string, many: string): string {
  return `${value.toLocaleString("en-US")} ${value === 1 ? one : many}`;
}

/** "1,234 traces and 56,789 spans", as the sweep and traces:prune report them. */
export function describeCounts(counts: { traces: number; spans: number }): string {
  return `${count(counts.traces, "trace", "traces")} and ${count(counts.spans, "span", "spans")}`;
}

/** The sweep's log line, or null when it deleted nothing. */
export function describeSweep(result: PruneResult, cutoff: Date): string | null {
  if (result.traces === 0) {
    return null;
  }
  const busy =
    result.busy === 0
      ? ""
      : `; ${count(result.busy, "trace", "traces")} being written to ${result.busy === 1 ? "waits" : "wait"} for the next sweep`;
  return `Retention: deleted ${describeCounts(result)} started before ${cutoff.toISOString()} in ${(result.durationMs / 1000).toFixed(1)} s${busy}.`;
}

export interface RetentionOptions {
  pool: Pool;
  days: number;
  log?: (line: string) => void;
  firstSweepMs?: number;
  intervalMs?: number;
  now?: () => Date;
}

export interface Retention {
  /** Runs a sweep now, unless one is running: then resolves to null. */
  sweep(): Promise<PruneResult | null>;
  stop(): void;
}

/**
 * Sweeps once `firstSweepMs` after starting and then every `intervalMs`.
 * Sweeps never overlap, and a failed one is logged and tried again at the
 * next interval. The timers do not keep the process alive.
 */
export function startRetention({
  pool,
  days,
  log = console.log,
  firstSweepMs = RETENTION_FIRST_SWEEP_MS,
  intervalMs = RETENTION_INTERVAL_MS,
  now = () => new Date(),
}: RetentionOptions): Retention {
  let running = false;
  let interval: NodeJS.Timeout | undefined;

  async function sweep(): Promise<PruneResult | null> {
    if (running) {
      return null;
    }
    running = true;
    const cutoff = retentionCutoff(days, now());
    try {
      const result = await pruneTraces(pool, { cutoff });
      const line = describeSweep(result, cutoff);
      if (line !== null) {
        log(line);
      }
      return result;
    } catch (error) {
      log(`Retention: the sweep failed and is tried again at the next one: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    } finally {
      running = false;
    }
  }

  const first = setTimeout(() => {
    void sweep();
    interval = setInterval(() => void sweep(), intervalMs);
    interval.unref();
  }, firstSweepMs);
  first.unref();

  return {
    sweep,
    stop() {
      clearTimeout(first);
      if (interval !== undefined) {
        clearInterval(interval);
      }
    },
  };
}
