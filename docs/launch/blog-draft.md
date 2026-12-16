> **DRAFT.** Not published. Check every number against a fresh run before publishing.

# Replaying AI agents from the step that broke

An agent run fails at step 7 of 9. Maybe a tool timed out, the model picked the wrong tool, or a parser choked on its output.

You fix the code, and now you want to know whether the fix works. That leaves two bad options:
- **Run the whole agent again.**
  - You pay for steps 1 to 6 a second time, in tokens and in minutes.
  - The model may not even take the same path to step 7.
- **Mock everything by hand.** You write fakes for each call before step 7, and they drift from what really happened.

Reincarn8 takes a third path: **replay the recorded run from the step that broke.**

## Record, then replay from step N

The SDK records every agent step, LLM call and tool call as a span, with its input and output. You wrap what the agent calls, and put one trace around the run:
- `wrapOpenAI` or `wrapAnthropic` for those clients;
- `reincarn8Middleware` and `traceTools` for the Vercel AI SDK;
- `r8.wrap` for your own functions and tools;
- `r8.trace` around the whole run, so that its spans form one trace.

To replay from a span, run your agent inside `r8.replay`:

```ts
const result = await r8.replay(
  { sourceTraceId, fromSpanId },
  () => runAgent(question),
);
```

What happens in the replay:
- **Before the chosen span:**
  - every LLM, tool and retrieval call returns its recorded result, without running;
  - no network calls, no tokens;
  - your own code runs again for real.
- **The chosen span and everything after it** run live, except some tool calls (below).
- **Matching:** each call is matched to the recording by kind, name and a hash of its input.
  - If your change altered a call before the replay point, the replay reports a divergence at that call, instead of quietly serving a recorded answer to a different question.
- **Tools after the replay point:**
  - a tool called with a recorded input returns its recorded result, without running;
  - a tool called with a new input is blocked, so a replay doesn't send a new email by accident;
  - a tool named in `liveTools` runs live in both cases.

In the repository's example, the weather agent's tool times out once and is retried. Replaying from that tool call:
- serves the first model call from the recording;
- runs the fixed tool and the final model call live.

The diff page puts the two runs side by side:
- the served step;
- the tool call that changed from error to ok, marked as the first divergence;
- the retry that exists only in the recording.

![The diff page](../screenshots/diff.png)

## Traces as tests

A recording you can replay is also a regression test.

`cassetteTest` from `@reincarn8/sdk/testing` saves a run to a cassette file:
- You commit the file.
- Every test run replays it offline: no API key, no model, no network.
- The test fails, and says what differs, when the agent:
  - makes a different call;
  - sends a different input;
  - ends differently;
  - returns something else (shown as a line diff).

Under the hood:
- **Recording** is one environment variable, `REINCARN8_RECORD=all`.
- **Pulling a trace from the server**, in a clone of the repository with the key in `REINCARN8_API_KEY`:

  ```bash
  npm install
  npm run build
  npx reincarn8 pull <traceId>
  ```

- **In GitHub Actions**, a composite action runs the cassette tests and writes a summary table to the job summary.

## How it decides what to serve

Three ideas carry the design:

1. **Sequence.** Every span carries the order it started in. Within each kind and name, replay matches a call by its input hash first, then in that order, so parallel tool calls are still served correctly.
2. **Regions.** Every divergence says where it happened:
   - before the replay point, where it is an error by default;
   - at the point;
   - after it, where it is expected, because that is what you changed.
3. **Only data crosses the boundary.**
   - A served call returns its recorded value and nothing else.
   - Side effects must flow through return values, and code that runs again must be deterministic.
   - The docs list these limits rather than hiding them.

## What it is not

Reincarn8 is not:
- **A durable-execution engine.** Temporal does that well.
- **A framework.** LangGraph's checkpoints serve agents built on LangGraph.
- **An eval platform.**

It records and replays calls from any TypeScript or Python agent.

The current limits:
- There are SDKs for TypeScript and Python only, and they are not on npm or PyPI yet.
- Traces that arrive over OpenTelemetry show in the viewer but cannot be replayed, because they carry no start order.

## Try it

The README's 60-second quickstart:
1. starts the server with Docker Compose;
2. runs the example agent;
3. replays it from the failed step.

The code is MIT licensed.
