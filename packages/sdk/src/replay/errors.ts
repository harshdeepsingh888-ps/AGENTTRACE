import type { ReplayDivergence, ReplaySetupErrorCode } from "./types";

/**
 * r8.replay could not start: the only error r8.replay rejects with, before
 * the replayed function runs. `code` says why.
 */
export class ReplaySetupError extends Error {
  override name = "ReplaySetupError";
  readonly code: ReplaySetupErrorCode;
  /** Span ids involved, for not_replayable: those whose recording cannot be served. */
  readonly spanIds: readonly string[];

  constructor(code: ReplaySetupErrorCode, message: string, spanIds: readonly string[] = []) {
    super(message);
    this.code = code;
    this.spanIds = spanIds;
  }
}

/**
 * Thrown at a call during replay, before the replay point, that differs
 * from the recording (with onDivergence "error", the default).
 */
export class ReplayDivergenceError extends Error {
  override name = "ReplayDivergenceError";
  readonly divergence: ReplayDivergence;

  constructor(divergence: ReplayDivergence) {
    super(divergence.message);
    this.divergence = divergence;
  }
}

/**
 * Thrown at a tool call after the replay point that would run live with a
 * new input, when the tool is not in liveTools: running it could repeat a
 * side effect (an email, a payment) the recording already made.
 */
export class ReplayBlockedError extends Error {
  override name = "ReplayBlockedError";
  readonly toolName: string;

  constructor(toolName: string) {
    super(`tool ${toolName} would run live with new input; add it to liveTools to allow`);
    this.toolName = toolName;
  }
}
