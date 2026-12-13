import { isTraceId } from "./cassette";
import { ReplaySetupError } from "./errors";

export interface ReadReplayOptions {
  sourceTraceId: string | undefined;
  cassette: unknown;
  fromSpanId: string | undefined;
  liveTools: "all" | ReadonlySet<string>;
  onDivergence: "error" | "live";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Checks at.replay's arguments. Throws ReplaySetupError invalid_options:
 * replay is opt-in, so a mistake in calling it is reported rather than
 * silently ignored, unlike the SDK's other options.
 */
export function readReplayOptions(options: unknown, fn: unknown): ReadReplayOptions {
  const invalid = (message: string) => new ReplaySetupError("invalid_options", `at.replay: ${message}`);
  if (!isRecord(options)) {
    throw invalid("the first argument must be an options object");
  }
  if (typeof fn !== "function") {
    throw invalid("the second argument must be the function to replay");
  }

  const { sourceTraceId, cassette, fromSpanId, liveTools, onDivergence } = options;
  if ((sourceTraceId === undefined) === (cassette === undefined)) {
    throw invalid("pass exactly one of sourceTraceId and cassette");
  }
  if (sourceTraceId !== undefined && !isTraceId(sourceTraceId)) {
    throw invalid("sourceTraceId must be a trace ID: 32 lowercase hex characters");
  }
  if (fromSpanId !== undefined && typeof fromSpanId !== "string") {
    throw invalid("fromSpanId, if given, must be the ID of the span where the replay goes live");
  }

  let tools: "all" | ReadonlySet<string>;
  if (liveTools === undefined) {
    tools = new Set();
  } else if (liveTools === "all") {
    tools = "all";
  } else if (Array.isArray(liveTools) && liveTools.every((name) => typeof name === "string")) {
    tools = new Set<string>(liveTools);
  } else {
    throw invalid('liveTools must be "all" or an array of tool names');
  }

  if (onDivergence !== undefined && onDivergence !== "error" && onDivergence !== "live") {
    throw invalid('onDivergence must be "error" or "live"');
  }

  return {
    sourceTraceId: typeof sourceTraceId === "string" ? sourceTraceId : undefined,
    cassette,
    fromSpanId: typeof fromSpanId === "string" ? fromSpanId : undefined,
    liveTools: tools,
    onDivergence: onDivergence ?? "error",
  };
}
