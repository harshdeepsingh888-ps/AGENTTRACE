import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { canonicalJson } from "./canonical";
import { TraceRecorder } from "./record";
import { validateCassette } from "./replay/cassette";
import { ReplaySetupError } from "./replay/errors";
import type { Cassette, CassetteSpan, ReplayDivergence, ReplayResult } from "./replay/types";
import { describeError } from "./serialize";
import { tracerOf } from "./tracer";
import type { AgentTrace, JsonValue } from "./types";

/**
 * Traces as tests: record a run once into a cassette file, then replay it
 * offline on every test run and fail when the agent no longer does what
 * it did. Works under any test runner (node:test, vitest, jest): a failed
 * check throws CassetteTestError. See docs/TESTING.md.
 */

/**
 * When cassetteTest records rather than replays:
 * - "none": never; the cassette file must exist;
 * - "missing": when the cassette file does not exist yet;
 * - "all": always, overwriting the cassette file.
 */
export type RecordMode = "none" | "missing" | "all";

export interface CassetteTestOptions<T> {
  /** The AgentTrace the run is recorded and replayed with. It needs no API key. */
  agentTrace: AgentTrace;
  /** Path of the cassette file, such as "test/cassettes/weather.cassette.json". */
  cassette: string;
  /** Runs the agent: the first trace it starts is the one recorded. */
  run: () => T | Promise<T>;
  /** Names the test in errors and reports. Default: the cassette file's name. */
  name?: string;
  /** Default: the AGENTTRACE_RECORD environment variable, else "none". */
  record?: RecordMode;
  /** Replays from this span rather than the whole run: it and what follows run live. */
  fromSpanId?: string;
  /** Tools allowed to run live after fromSpanId, as in at.replay. */
  liveTools?: "all" | readonly string[];
  /** Also fail when the run returns another value than it recorded. Default true. */
  compareOutput?: boolean;
}

export interface CassetteTestResult<T> {
  /** What run returned. */
  value: T;
  /** How the replay went; absent when the run was recorded. */
  replay?: ReplayResult<T>;
  /** Whether the run was recorded (and the cassette file written). */
  recorded: boolean;
}

/** Thrown by cassetteTest when a replay differs from its cassette, or a cassette is missing. */
export class CassetteTestError extends Error {
  override readonly name = "CassetteTestError";
  /** One line per difference. */
  readonly failures: readonly string[];
  /** The replay that differed, if it ran. */
  readonly replay: ReplayResult<unknown> | undefined;

  constructor(message: string, failures: readonly string[], replay?: ReplayResult<unknown>) {
    super(message);
    this.failures = failures;
    this.replay = replay;
  }
}

const RECORD_MODES: readonly RecordMode[] = ["none", "missing", "all"];

/** Reads and checks a cassette file; throws ReplaySetupError invalid_cassette if it is not one. */
export function loadCassette(file: string): Cassette {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ReplaySetupError("invalid_cassette", `Cannot read the cassette ${file}: ${reason}`);
  }
  return validateCassette(parsed);
}

/** Writes a cassette file: pretty JSON, LF line endings, a final newline. Creates its directory. */
export function saveCassette(file: string, cassette: Cassette): void {
  validateCassette(cassette);
  mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  writeFileSync(file, `${JSON.stringify(cassette, null, 2)}\n`, "utf8");
}

function recordMode(option: RecordMode | undefined): RecordMode {
  if (option !== undefined) {
    if (!RECORD_MODES.includes(option)) {
      throw new CassetteTestError(`cassetteTest: record must be "none", "missing" or "all"`, []);
    }
    return option;
  }
  const fromEnv = process.env.AGENTTRACE_RECORD;
  if (fromEnv === undefined || fromEnv === "") {
    return "none";
  }
  const mode = RECORD_MODES.find((candidate) => candidate === fromEnv);
  if (mode === undefined) {
    throw new CassetteTestError(`cassetteTest: AGENTTRACE_RECORD must be "none", "missing" or "all", not ${JSON.stringify(fromEnv)}`, []);
  }
  return mode;
}

function defaultName(file: string): string {
  return path.basename(file).replace(/\.cassette\.json$|\.json$/, "");
}

function slug(name: string): string {
  const text = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return text === "" ? "cassette" : text.slice(0, 100);
}

interface Report {
  name: string;
  cassette: string;
  status: "passed" | "failed" | "recorded";
  durationMs: number;
  calls: { cached: number; live: number; blocked: number } | null;
  divergences: Array<Pick<ReplayDivergence, "kind" | "region" | "name" | "message">>;
  failure: string | null;
}

/** Writes `<AGENTTRACE_REPORT_DIR>/<slug>.json` when that variable is set. */
function writeReport(report: Report): void {
  const dir = process.env.AGENTTRACE_REPORT_DIR;
  if (dir === undefined || dir === "") {
    return;
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${slug(report.name)}.json`), `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

function errorText(error: unknown): string {
  const described = describeError(error);
  return described.type === undefined ? described.message : `${described.type}: ${described.message}`;
}

/** The recorded root span: the first span without a parent. */
function recordedRoot(cassette: Cassette): CassetteSpan | undefined {
  return cassette.spans.find((span) => span.parentSpanId === null);
}

/** Pretty canonical JSON, for a line diff. */
function prettyCanonical(value: JsonValue | undefined): string[] {
  if (value === undefined) {
    return ["(nothing)"];
  }
  return JSON.stringify(JSON.parse(canonicalJson(value)), null, 2).split("\n");
}

/**
 * A compact line diff: changed lines only, "-" as recorded and "+" as
 * replayed, with one line of context, at most `limit` lines.
 */
export function lineDiff(recorded: readonly string[], replayed: readonly string[], limit = 30): string[] {
  const n = recorded.length;
  const m = replayed.length;
  // Longest common subsequence; outputs are small, and a cap keeps it so.
  if (n * m > 1_000_000) {
    return [...recorded.slice(0, limit / 2).map((line) => `- ${line}`), ...replayed.slice(0, limit / 2).map((line) => `+ ${line}`)];
  }
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      const row = lcs[i] as number[];
      row[j] = recorded[i] === replayed[j] ? (lcs[i + 1]?.[j + 1] ?? 0) + 1 : Math.max(lcs[i + 1]?.[j] ?? 0, row[j + 1] ?? 0);
    }
  }
  const ops: Array<{ mark: " " | "-" | "+"; line: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && recorded[i] === replayed[j]) {
      ops.push({ mark: " ", line: recorded[i] as string });
      i += 1;
      j += 1;
    } else if (i < n && (j === m || (lcs[i + 1]?.[j] ?? 0) >= (lcs[i]?.[j + 1] ?? 0))) {
      ops.push({ mark: "-", line: recorded[i] as string });
      i += 1;
    } else {
      ops.push({ mark: "+", line: replayed[j] as string });
      j += 1;
    }
  }
  const keep = ops.map((op, index) =>
    op.mark !== " " || ops[index - 1]?.mark !== undefined && ops[index - 1]?.mark !== " " || (ops[index + 1]?.mark ?? " ") !== " ",
  );
  const lines: string[] = [];
  ops.forEach((op, index) => {
    if (keep[index]) {
      lines.push(`${op.mark} ${op.line}`);
    } else if (keep[index - 1]) {
      lines.push("  ...");
    }
  });
  return lines.length > limit ? [...lines.slice(0, limit), `  ... (${lines.length - limit} more lines)`] : lines;
}

/**
 * Runs `run` against a cassette file. Records it (at.record) when the
 * record mode says so, writing the file; otherwise replays it offline
 * (at.replay, the whole run unless fromSpanId is given) and throws
 * CassetteTestError when:
 *
 * - a call before the replay point diverged from the recording;
 * - the run succeeded where the recording failed, or the other way, or
 *   failed with another error name or message;
 * - with compareOutput, the run returned another value (compared as
 *   canonical JSON), shown as a line diff.
 *
 * Otherwise it resolves with what the run returned, or throws what the
 * run threw, as the run itself would.
 */
export async function cassetteTest<T>(options: CassetteTestOptions<T>): Promise<CassetteTestResult<Awaited<T>>> {
  const started = Date.now();
  const file = options.cassette;
  const name = options.name ?? defaultName(file);
  const mode = recordMode(options.record);
  const at = options.agentTrace;
  const tracer = tracerOf(at);
  if (tracer === undefined) {
    throw new CassetteTestError("cassetteTest: agentTrace must be an AgentTrace from createAgentTrace()", []);
  }

  if (mode === "all" || (mode === "missing" && !existsSync(file))) {
    const recorded = await at.record(options.run);
    saveCassette(file, recorded.cassette);
    writeReport({
      name,
      cassette: file,
      status: "recorded",
      durationMs: Date.now() - started,
      calls: null,
      divergences: [],
      failure: recorded.outcome.ok ? null : errorText(recorded.outcome.error),
    });
    if (!recorded.outcome.ok) {
      throw recorded.outcome.error;
    }
    return { value: recorded.outcome.value, recorded: true };
  }

  if (!existsSync(file)) {
    const message = `cassetteTest ${JSON.stringify(name)}: no cassette at ${file}. Record it once with AGENTTRACE_RECORD=missing.`;
    writeReport({ name, cassette: file, status: "failed", durationMs: Date.now() - started, calls: null, divergences: [], failure: message });
    throw new CassetteTestError(message, [message]);
  }
  const cassette = loadCassette(file);
  // A divergence throws at the call (onDivergence "error"), so a changed
  // call never reaches a real model or tool: the test stays offline. The
  // replay's own trace is collected too, to compare its root with the
  // recorded one.
  const replayRecorder = new TraceRecorder();
  const replay = await tracer.replay<T>(
    { cassette, fromSpanId: options.fromSpanId, liveTools: options.liveTools },
    options.run,
    replayRecorder,
  );

  const failures: string[] = [];
  for (const divergence of replay.divergences) {
    if (divergence.region !== "after") {
      failures.push(`${divergence.kind} (${divergence.region}): ${divergence.message}`);
    }
  }

  // The recorded root span against the replay's: how each ended, and what
  // each returned, recorded the same way. After a divergence the run
  // stopped there, so they say nothing more.
  const root = failures.length === 0 ? recordedRoot(cassette) : undefined;
  if (root !== undefined) {
    const replayedCassette = replayRecorder.cassette(new Date());
    const replayed = replayedCassette === undefined ? undefined : recordedRoot(replayedCassette);
    if (replayed === undefined) {
      failures.push("outcome: the replay started no trace");
    } else if (root.status !== replayed.status) {
      failures.push(
        root.status === "ok"
          ? `outcome: the recording succeeded, the replay failed with ${spanErrorText(replayed)}`
          : `outcome: the recording failed with ${spanErrorText(root)}, the replay succeeded`,
      );
    } else if (root.status === "error") {
      if (root.error?.type !== replayed.error?.type || root.error?.message !== replayed.error?.message) {
        failures.push(`outcome: the recording failed with ${spanErrorText(root)}, the replay with ${spanErrorText(replayed)}`);
      }
    } else if (options.compareOutput !== false && cassetteHasContent(cassette)) {
      const recordedOutput = outputOf(root);
      const replayedOutput = outputOf(replayed);
      const same =
        recordedOutput === undefined || replayedOutput === undefined
          ? recordedOutput === replayedOutput
          : canonicalJson(recordedOutput) === canonicalJson(replayedOutput);
      if (!same) {
        failures.push(
          [
            "output: the run returned another value than it recorded",
            ...lineDiff(prettyCanonical(recordedOutput), prettyCanonical(replayedOutput)).map((line) => `    ${line}`),
          ].join("\n"),
        );
      }
    }
  }

  const passed = failures.length === 0;
  writeReport({
    name,
    cassette: file,
    status: passed ? "passed" : "failed",
    durationMs: Date.now() - started,
    calls: replay.calls,
    divergences: replay.divergences.map(({ kind, region, name: spanName, message }) => ({ kind, region, name: spanName, message })),
    failure: passed ? null : (failures[0] as string),
  });
  if (!passed) {
    const message = [
      `cassetteTest ${JSON.stringify(name)}: the replay differs from ${file}`,
      ...failures.map((failure) => `  ${failure}`),
      "If the change is intended, record the cassette again with AGENTTRACE_RECORD=all.",
    ].join("\n");
    throw new CassetteTestError(message, failures, replay);
  }
  if (!replay.outcome.ok) {
    throw replay.outcome.error;
  }
  return { value: replay.outcome.value, replay, recorded: false };
}

function spanErrorText(span: CassetteSpan): string {
  const error = span.error;
  if (error === undefined) {
    return "an error";
  }
  return error.type === undefined ? error.message : `${error.type}: ${error.message}`;
}

function outputOf(span: CassetteSpan): JsonValue | undefined {
  return Object.prototype.hasOwnProperty.call(span, "output") ? span.output : undefined;
}

/** False for a cassette recorded with captureContent: false: no output to compare. */
function cassetteHasContent(cassette: Cassette): boolean {
  return cassette.spans.some(
    (span) => Object.prototype.hasOwnProperty.call(span, "input") || Object.prototype.hasOwnProperty.call(span, "output"),
  );
}
