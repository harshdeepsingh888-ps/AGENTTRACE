# AgentTrace vision

AgentTrace is a **replay-first debugger for AI agents**. It works with any agent
framework, and TypeScript comes first.

> Reproduce any agent failure from the exact step it broke, without paying again
> for the steps before it.

## What it does

**Record.** An SDK runs inside the developer's own app. It captures every agent
step, LLM call and tool call as spans in a trace and sends them to the
AgentTrace server.

**Replay from any step.** Re-run an agent from step N. Steps 1..N-1 return their
recorded outputs, so they cost nothing and give the same result every time.
Step N onward runs live, and the old and new runs are compared side by side.

**Traces as tests.** Recorded traces become offline regression tests in CI.

## Principles

- **Developer-first.** The fastest path from "my agent did something weird" to
  "I see exactly why" wins over everything else.
- **Framework-agnostic.** Never make users restructure their agent to use
  AgentTrace. Instrumentation wraps what they already have.
- **Production-minded.**
  - Data is isolated per project.
  - Payloads have size limits.
  - Retries never create duplicates.
- **Useful over impressive.** Ship the thing that saves a debugging session
  before the thing that demos well.

## Not built until after replay ships

These are deliberately out of scope until replay works end to end:

- dashboards and analytics
- an evals platform
- organizations and permissions
- retention policies
- alerting
- billing

## Roadmap

1. **Trace core** (done). Server-side schema, API keys, span ingestion and the trace
   query API.
2. **TypeScript SDK** (done). The repo is split into npm workspaces.
3. **Trace viewer UI** (done).
4. **Replay and diff** (done). Replay a recorded trace from any step, and
   compare the two runs; see [REPLAY.md](REPLAY.md). It retired the earlier DAG executor and node types (`runs/`,
   `execution/`, `nodes/` and the `/runs` API), whose tables migration 004
   drops.
5. **Traces as tests** (done). `@agenttrace/sdk/testing`, the `agenttrace`
   CLI, a GitHub Action, and Vercel AI SDK support; see [TESTING.md](TESTING.md).
6. **Self-hosting and OpenTelemetry** (done). A Docker image and compose
   file ([SELF_HOSTING.md](SELF_HOSTING.md)), and OTLP/HTTP JSON ingestion
   ([OTLP.md](OTLP.md)).
7. **Python SDK** (done). The same spans, LLM wrappers, replay and cassette tests
   as the TypeScript SDK; see [python/README.md](../python/README.md).
8. **Later.**
   - evals
   - hosted cloud

Trace and span IDs already use the OpenTelemetry formats (32 and 16 lowercase
hex characters), so OTLP ingestion can be added without changing the schema.
