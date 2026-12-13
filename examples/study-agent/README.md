# Study agent

"Quiz me on <topic> from my notes": a Vercel AI SDK agent that runs on a local model.

How it works:
1. It searches the markdown notes in [`notes/`](notes).
2. It reads the most relevant note.
3. It writes three quiz questions to `out/flashcards-<topic>.md`.

Every model call and tool call is traced with `@agenttrace/sdk`:
- the model through `agentTraceMiddleware`;
- the tools through `traceTools`.

| Tool | Does |
| --- | --- |
| `search_notes(query)` | Read-only. Returns the lines of each note that mention the query |
| `read_note(file)` | Read-only. Reads one `.md` or `.txt` note |
| `save_flashcards(topic, cards)` | Writes `out/flashcards-<topic>.md` |

The tools refuse any path outside `notes/` (for reading) or `out/` (for writing):
- `../`;
- absolute paths;
- another drive.

`test/tools.test.ts` checks this.

## Run it on Windows with Ollama

1. Install Ollama from https://ollama.com/download. It starts a server on `http://localhost:11434`.
2. Pull a model that can call tools (PowerShell):

   ```powershell
   ollama pull llama3.1
   ```

3. From the repository root, install, then quiz yourself:

   ```powershell
   npm install
   ```

   ```powershell
   npm run quiz -w examples/study-agent -- "deadlocks"
   ```

The same commands work on macOS and Linux.

### Another model or server

Any OpenAI-compatible server works, such as LM Studio, vLLM or a hosted API. Set these variables (PowerShell syntax shown):

| Variable | Default |
| --- | --- |
| `STUDY_AGENT_BASE_URL` | `http://localhost:11434/v1` |
| `STUDY_AGENT_MODEL` | `llama3.1` |
| `STUDY_AGENT_API_KEY` | none (Ollama needs none) |

```powershell
$env:STUDY_AGENT_MODEL = "qwen2.5:7b"
```

Small models sometimes skip a tool or answer without calling one. The trace shows exactly which step went wrong.

### See the trace

Without an AgentTrace key, the agent runs and records nothing. To see the trace:
1. Start the server and web UI as in the [root README](../../README.md).
2. Create a key.
3. Put it in the repository's `.env` as `AGENTTRACE_API_KEY`.

## Tests, offline

```powershell
npm test -w examples/study-agent
```

No model or server is needed:

| Test | Checks |
| --- | --- |
| `tools.test.ts` | The tools, and path traversal |
| `quiz.cassette.test.ts` | Replays `test/cassettes/quiz.cassette.json` and fails if the agent no longer makes the same calls with the same inputs, or ends another way. The cassette was recorded from the scripted model in `test/scripted-model.ts`. See [docs/TESTING.md](../../docs/TESTING.md) |
| `replay.test.ts` | Replays from `read_note` with a model that writes other flashcards. `save_flashcards` is a new side effect after the replay point, so it is blocked unless the replay lists it in `liveTools` |

After an intended change, record the cassette again:

```powershell
npm run record -w examples/study-agent
```

Then review the cassette's diff before you commit it. The script sets `AGENTTRACE_RECORD=all` through a small node launcher, so it works in PowerShell, cmd and bash alike.

## The notes

The three notes are original study notes, written for this example:
- `os-deadlock.md`: deadlock and the Coffman conditions;
- `dbms-pagination.md`: keyset vs OFFSET pagination;
- `dsa-hashing.md`: hashing.

Replace them with your own.
