import { createAgentTraceWith, type TracerDeps } from "../../src/tracer";
import type { AgentTrace, AgentTraceOptions, AgentTraceProblem, ExportedSpan } from "../../src/types";
import { FakeClock } from "./fake-clock";
import { FakeFetch } from "./fake-fetch";

export interface TestTrace {
  at: AgentTrace;
  clock: FakeClock;
  transport: FakeFetch;
  problems: AgentTraceProblem[];
  /** Flushes, then returns every span sent so far. */
  sent(): Promise<ExportedSpan[]>;
}

/** An AgentTrace on a fake clock and transport, collecting problems. */
export function createTestTrace(
  options: Partial<AgentTraceOptions> = {},
  deps: TracerDeps = {},
): TestTrace {
  const clock = new FakeClock();
  const transport = new FakeFetch();
  const problems: AgentTraceProblem[] = [];
  const at = createAgentTraceWith(
    {
      apiKey: "at_test_key",
      baseUrl: "http://agenttrace.test",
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
