# Demo script: 90 seconds

A screen recording that shows record, replay and diff, then traces as tests. The example agent uses a scripted model, so no model key is needed:
- The `npm start` and `npm run replay` steps were checked against `docker-compose.full.yml`.
- The cassette test runs offline.

**Before recording:**
- The stack is up (`docker compose -f docker-compose.full.yml up -d --build --wait`).
- `npm install` has run.
- A key is in `REINCARN8_API_KEY`.
- The viewer is open at http://localhost:4000 with the key pasted in.
- The terminal font is large, and the browser window is 1440×900.

| Time | Screen | Say |
| --- | --- | --- |
| 0:00–0:10 | The README hero: the demo GIF and the three screenshots | "Agents fail halfway through. Re-running them costs tokens and often doesn't reproduce the bug. Reincarn8 replays a run from the step that broke." |
| 0:10–0:25 | Terminal: `npm start -w examples/basic-agent` | "This weather agent is traced with a few lines: a wrapped model client, a wrapped tool, and one trace around the run. Its weather tool timed out once, then was retried." |
| 0:25–0:40 | Viewer: the trace list, open the new trace, click the red `get_weather` span | "Here's the run. The span tree shows the timeout, its error and its input." |
| 0:40–0:55 | Terminal: `npm run replay -w examples/basic-agent -- <traceId>` | "Now replay from that failed call, with the API fixed. The model call before it is served from the recording: zero tokens, zero network. Everything from the failure on runs live." |
| 0:55–1:10 | Viewer: open the diff link the script printed, then click "Jump to first divergence" | "The diff lines the two runs up: one step served, the tool flipped from error to ok, and the retry is gone." |
| 1:10–1:25 | Editor: `examples/basic-agent/test/weather.cassette.test.ts`. Then the terminal: `npm run test:replay -w examples/basic-agent`, passing | "A recording is also a test. This one replays offline in CI and fails when the agent makes a different call or answers differently." |
| 1:25–1:30 | The README's 60-second quickstart | "Self-hosted, MIT, one Docker Compose file. Link below." |

**Retakes:**
- If the trace list is crowded, start from a fresh stack:

  ```bash
  docker compose -f docker-compose.full.yml down -v
  ```

  Then bring it up again and create a new key. Set it in `REINCARN8_API_KEY` and paste it into the viewer: the old one no longer works.
- Trace IDs differ on every run: copy the one the example prints.

## Regenerating the visuals

The README's demo GIF and its three screenshots are made by a script, not by
hand. After a UI change or a rename, regenerate them from the repository root:

```bash
npm run demo:capture
```

It needs Docker and Playwright's Chromium (`npx playwright install chromium`,
once), or another Chromium or Chrome named by `REINCARN8_CAPTURE_CHROMIUM`
(see below), and takes about a minute. No ffmpeg: the GIF is encoded in
JavaScript with gifenc. The script:
- starts a throwaway PostgreSQL container, `reincarn8-demo-capture`, and the
  server from source on a free port;
- records three runs of `examples/basic-agent` and one replay of the last
  one from its failed `get_weather` call;
- writes `docs/screenshots/trace-list.png` (1440 wide at 2×, cut just below
  the list), `trace-detail.png` and `diff.png` (1440×900 at 2×) and
  `demo.gif` (1200×750, about 13 seconds, looping), under the names the
  README links to;
- stops the server and removes the container, even when a step fails.

Two captures give the same pixels. `scripts/capture-demo/freeze.mjs` fixes
each run's start time, its trace and span IDs, and its span durations (the
example's own sleeps: 30 ms per model call, 20 ms per tool call). The browser
runs with a fixed clock, the UTC time zone and the en-US locale, and shows the
quickstart's http://localhost:4000 whatever port the server got. To check,
capture twice and compare:

```bash
npm run demo:capture -- --out ../capture-1
npm run demo:capture -- --out ../capture-2
node scripts/capture-demo/compare.mjs ../capture-1 ../capture-2
```

`--out` also keeps every GIF frame as a PNG, in `frames/`. Other options:
- `--no-gif`: the screenshots only;
- `--database-url <url>`: use that database instead of a container. It is
  refused if it already holds traces, unless you add `--force`. Nothing in it is
  dropped;
- `REINCARN8_CAPTURE_CHROMIUM=<path>` (an environment variable): launch that
  Chromium or Chrome instead of the build Playwright installed. Use it where
  Playwright's own build is missing, for example on Linux when it looks for a
  headless shell that is not installed. If the path does not exist, the
  capture stops before it starts anything. Different browsers can draw the
  same page a little differently, so compare only captures made with the same
  one:

  ```bash
  REINCARN8_CAPTURE_CHROMIUM=/usr/bin/chromium npm run demo:capture
  ```

The GIF's story (what is clicked, and how long each screen holds) is
`recordGif()` in `scripts/capture-demo.mjs`. The web package's older
`npm run screenshots` writes the same three PNGs at 1× from the end-to-end
tests, with real times and IDs. Prefer `npm run demo:capture`.
