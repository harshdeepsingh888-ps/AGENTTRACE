import type { Reincarn8Logger, Reincarn8Problem, ProblemType } from "./types";

/** How the SDK reports a problem. Never throws. */
export type Report = (type: ProblemType, message: string, error?: unknown) => void;

function errorText(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  try {
    return String(error);
  } catch {
    return "unknown error";
  }
}

/**
 * The default logger: each problem type once, to console.warn. A problem
 * that happens on every span (a down server, an over-full queue) would
 * otherwise flood the application's logs.
 */
export function createDefaultLogger(warn: (message: string) => void = console.warn): Reincarn8Logger {
  const seen = new Set<ProblemType>();
  return (problem: Reincarn8Problem) => {
    if (seen.has(problem.type)) {
      return;
    }
    seen.add(problem.type);
    const detail = problem.error === undefined ? "" : ` (${errorText(problem.error)})`;
    warn(`[reincarn8] ${problem.message}${detail}`);
  };
}

export function createReport(logger: Reincarn8Logger | undefined): Report {
  const sink = logger ?? createDefaultLogger();
  return (type, message, error) => {
    try {
      sink(error === undefined ? { type, message } : { type, message, error });
    } catch {
      // A throwing logger must not turn a reported problem into a thrown one.
    }
  };
}
