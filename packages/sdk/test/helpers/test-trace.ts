import { createObsyraWith, type TracerDeps } from "../../src/tracer";
import type { Obsyra, ObsyraOptions, ObsyraProblem, ExportedSpan } from "../../src/types";
import { FakeClock } from "./fake-clock";
import { FakeFetch } from "./fake-fetch";

export interface TestTrace {
  at: Obsyra;
  clock: FakeClock;
  transport: FakeFetch;
  problems: ObsyraProblem[];
  /** Flushes, then returns every span sent so far. */
  sent(): Promise<ExportedSpan[]>;
}

/** An Obsyra on a fake clock and transport, collecting problems. */
export function createTestTrace(
  options: Partial<ObsyraOptions> = {},
  deps: TracerDeps = {},
): TestTrace {
  const clock = new FakeClock();
  const transport = new FakeFetch();
  const problems: ObsyraProblem[] = [];
  const at = createObsyraWith(
    {
      apiKey: "at_test_key",
      baseUrl: "http://obsyra.test",
      fetch: transport.fetch,
      clock,
      logger: (problem) => problems.push(problem),
      ...options,
    },
    { env: {}, onBeforeExit: () => () => {}, jitter: () => 0.5, ...deps },
  );
  return {
    at,
    clock,
    transport,
    problems,
    async sent() {
      await at.flush();
      return transport.spans;
    },
  };
}

/** The span named `name`; fails the test if there is not exactly one. */
export function only(spans: readonly ExportedSpan[], name: string): ExportedSpan {
  const matches = spans.filter((span) => span.name === name);
  if (matches.length !== 1) {
    throw new Error(`expected one span named ${name}, got ${matches.length}`);
  }
  return matches[0] as ExportedSpan;
}
