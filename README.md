# AgentTrace

AgentTrace is a **replay-first debugger for AI agents**. It works with any
agent framework, and TypeScript comes first.

> Reproduce any agent failure from the exact step it broke, without paying again
> for the steps before it.

- **Record:** an SDK captures every agent step, LLM call and tool call as
  spans.
- **Replay from step N:** steps 1..N-1 return their recorded outputs, step N
  onward runs live, and the two runs are compared.
- **Traces as tests:** recorded traces become regression tests in CI.

See [docs/VISION.md](docs/VISION.md) for the principles and the roadmap.

**Status:** Phase 1, the trace core, is done. The server stores spans and
serves traces. The TypeScript SDK comes next, so for now you send spans with
plain HTTP. The wire contract is in
[docs/INGESTION_API.md](docs/INGESTION_API.md).

## Quickstart

You need Node.js 20 or later and Docker.

1. Start PostgreSQL 16:

   ```bash
   docker compose up -d
   ```

   It listens on `127.0.0.1:5432`. If something else already uses that port,
   run `POSTGRES_PORT=55432 docker compose up -d` instead, and change the port
   in `DATABASE_URL` in step 2 to match.

2. Create your `.env` (on Windows: `copy .env.example .env`):

   ```bash
   cp .env.example .env
   ```

3. Install dependencies and create the tables:

   ```bash
   npm install
   npm run db:migrate
   ```

4. Create a project and an API key:

   ```bash
   npm run keys:create -- --project "my-agent"
   ```

   The key (`at_...`) is printed **once**. Only its hash is stored, so copy it
   now.

5. Start the server on port 4000:

   ```bash
   npm run dev
   ```

## Send and fetch a trace

[`examples/trace.json`](examples/trace.json) holds a 3-span trace:

- an agent span,
- the agent's LLM call,
- a weather tool call made from that LLM call, which timed out.

Run these commands in a second terminal, from the repository root.

```bash
export AGENTTRACE_API_KEY="at_..."   # the key from step 4

# Ingest the trace
curl -s -X POST http://localhost:4000/v1/spans \
  -H "Authorization: Bearer $AGENTTRACE_API_KEY" \
  -H "Content-Type: application/json" \
  --data-binary @examples/trace.json
# {"accepted":3,"duplicates":0}

# List traces, newest first
curl -s "http://localhost:4000/v1/traces?limit=10" \
  -H "Authorization: Bearer $AGENTTRACE_API_KEY"

# Fetch the trace with its span tree
curl -s http://localhost:4000/v1/traces/4bf92f3577b34da6a3ce929d0e0e4736 \
  -H "Authorization: Bearer $AGENTTRACE_API_KEY"
```

Sending the same batch again is safe: it returns
`{"accepted":0,"duplicates":3}` and changes nothing.

The list shows one trace with status `ok`, 3 spans and 1 error. The tool
call failed but the agent still answered, and a trace takes its status from
its root span. The detail response nests `get_weather` under `chat` under
`weather-agent`. The full response is in
[docs/INGESTION_API.md](docs/INGESTION_API.md#example).

In PowerShell, use `curl.exe` and quote the `@` argument:

```powershell
$env:AGENTTRACE_API_KEY = "at_..."
curl.exe -s -X POST http://localhost:4000/v1/spans -H "Authorization: Bearer $env:AGENTTRACE_API_KEY" -H "Content-Type: application/json" --data-binary "@examples/trace.json"
curl.exe -s http://localhost:4000/v1/traces/4bf92f3577b34da6a3ce929d0e0e4736 -H "Authorization: Bearer $env:AGENTTRACE_API_KEY"
```

## API

| Route | Auth | Purpose |
| --- | --- | --- |
| `POST /v1/spans` | API key | Ingest 1–1000 spans. Idempotent and all-or-nothing |
| `GET /v1/traces?limit=&cursor=` | API key | List traces, newest first, with keyset pagination |
| `GET /v1/traces/:traceId` | API key | One trace: summary, span tree and orphans |
| `GET /health` | none | Liveness check |
| `/runs` | none | Legacy DAG-runs API. Phase 4 (replay) replaces it |

Every field, limit and status code is in
[docs/INGESTION_API.md](docs/INGESTION_API.md).

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | (required) | PostgreSQL connection string |
| `PORT` | `4000` | HTTP port |
| `INGEST_MAX_BODY_BYTES` | `5242880` (5 MiB) | Largest `POST /v1/spans` body, measured after decompression |
| `TEST_DATABASE_URL` | unset | Database for the integration tests. They are skipped when this is unset |

## Tests

```bash
npm run typecheck
npm test
```

`npm test` needs no database. The PostgreSQL integration tests are skipped,
with a message saying so, unless `TEST_DATABASE_URL` points at a disposable
database. When it is set, the tests apply the migrations to that database
first.

With the compose database:

```bash
docker compose exec postgres createdb -U postgres agenttrace_test
TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/agenttrace_test npm test
```

## Layout

The repository is an npm workspace. Run every command above from the root:
it delegates to the right package.

| Path | Contents |
| --- | --- |
| `packages/server/` | The API server, `@agenttrace/server` |
| `packages/sdk/` | The TypeScript SDK, `@agenttrace/sdk` |
| `examples/basic-agent/` | An example agent traced with the SDK |
| `docs/` | The vision and the ingestion contract |

The server source is under `packages/server/src/`.

| Path | Contents |
| --- | --- |
| `modules/tracing/` | Span validation, ingestion, trace queries, tree building, cursors |
| `modules/auth/` | API keys and the bearer-token middleware |
| `middleware/` | The shared JSON error handler |
| `shared/` | Errors, JSON types and request validators used by every module |
| `config/` | Database pool, migration runner, limits, and loading the root `.env` |
| `scripts/` | `create-key.ts`, behind `npm run keys:create` |
| `modules/runs/`, `execution/`, `nodes/`, `graph/` | Legacy DAG executor. Roadmap Phase 4 replaces it |

Migrations live in `packages/server/migrations/`. `002_create_tracing_tables.sql` maps
every span column to its OpenTelemetry GenAI attribute.
