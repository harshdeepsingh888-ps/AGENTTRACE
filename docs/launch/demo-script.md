# Demo script: 90 seconds

A screen recording that shows record, replay and diff, then traces as tests. The example agent uses a scripted model, so no model key is needed:
- The `npm start` and `npm run replay` steps were checked against `docker-compose.full.yml`.
- The cassette test runs offline.

**Before recording:**
- The stack is up (`docker compose -f docker-compose.full.yml up -d --build --wait`).
- A key is in `AGENTTRACE_API_KEY`.
- The viewer is open at http://localhost:4000 with the key pasted in.
- The terminal font is large, and the browser window is 1440×900.

| Time | Screen | Say |
| --- | --- | --- |
| 0:00–0:10 | The README hero: the three screenshots | "Agents fail halfway through. Re-running them costs tokens and often doesn't reproduce the bug. AgentTrace replays a run from the step that broke." |
| 0:10–0:25 | Terminal: `npm start -w examples/basic-agent` | "This weather agent is traced with a few lines: a wrapped model client, a wrapped tool, and one trace around the run. Its weather tool timed out once, then was retried." |
| 0:25–0:40 | Viewer: the trace list, open the new trace, click the red `get_weather` span | "Here's the run. The span tree shows the timeout, its error and its input." |
| 0:40–0:55 | Terminal: `npm run replay -w examples/basic-agent -- <traceId>` | "Now replay from that failed call, with the API fixed. The model call before it is served from the recording: zero tokens, zero network. Everything from the failure on runs live." |
| 0:55–1:10 | Viewer: open the diff link the script printed, then click "Jump to first divergence" | "The diff lines the two runs up: one step served, the tool flipped from error to ok, and the retry is gone." |
| 1:10–1:25 | Editor: `examples/basic-agent/test/weather.cassette.test.ts`. Then the terminal: `npm run test:replay -w examples/basic-agent`, passing | "The same recording is a test. It replays offline in CI and fails when the agent makes a different call or answers differently." |
| 1:25–1:30 | The README's 60-second quickstart | "Self-hosted, MIT, one Docker Compose file. Link below." |

**Retakes:**
- If the trace list is crowded, start from a fresh stack:

  ```bash
  docker compose -f docker-compose.full.yml down -v
  ```

  Then bring it up again and create a new key.
- Trace IDs differ on every run: copy the one the example prints.
