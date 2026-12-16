# Self-hosting

Reincarn8 runs as one container, holding both the API and the web UI, next to a PostgreSQL database.

| | Image or file |
| --- | --- |
| Server image | Built from the [`Dockerfile`](../Dockerfile) |
| Base | `node:22-slim` |
| User | `node` (non-root) |
| Port | 4000 |
| Health check | Built in: `/healthz` |
| Database | PostgreSQL 16, which [`docker-compose.full.yml`](../docker-compose.full.yml) runs beside the server |

## Quick start

You need Docker with Compose v2. Run these from a checkout of this repository.

1. Choose a database password before the first start. The database keeps it.

   ```bash
   # bash
   export POSTGRES_PASSWORD='choose-a-long-random-password'
   ```

   ```powershell
   # PowerShell
   $env:POSTGRES_PASSWORD = "choose-a-long-random-password"
   ```

2. Build and start the stack:

   ```bash
   docker compose -f docker-compose.full.yml up -d --build
   ```

3. Create an API key for a project:

   ```bash
   docker compose -f docker-compose.full.yml exec server npm run keys:create -- --project my-app
   ```

Open http://localhost:4000 and paste the key into the viewer. Point the SDK at the server with `REINCARN8_BASE_URL=http://127.0.0.1:4000` and `REINCARN8_API_KEY`.

What happens on start:
- The server applies any pending migrations (`MIGRATE_ON_START=1`) before it listens.
- If they fail, it exits without starting, and Compose restarts it.

`npm run self-host:smoke` runs the whole path, the same as CI does:
1. builds and starts the stack;
2. checks `/healthz`;
3. creates a key;
4. ingests `examples/trace.json`;
5. reads the trace back;
6. removes the stack and its volume.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | none (required) | PostgreSQL connection string. Percent-encode special characters in the password, such as `@ : / ?` |
| `PORT` | `4000` | The port the server listens on inside the container |
| `HOST` | `0.0.0.0` in the image; `127.0.0.1` when run from source | The address the server listens on. Inside a container it has to be `0.0.0.0`; the compose file then publishes the port on `127.0.0.1` only. **Outside a container, `0.0.0.0` exposes the server to your network**, over plain HTTP |
| `MIGRATE_ON_START` | unset | `1` applies pending migrations before listening, and refuses to start if they fail. Migrations hold an advisory lock, so several replicas starting at once are safe |
| `INGEST_MAX_BODY_BYTES` | `5242880` (5 MiB) | The largest `POST /v1/spans` body |
| `REINCARN8_UI_DIR` | the built UI in the image | Serve the web UI from another folder |
| `REINCARN8_ESTIMATE_COSTS` | `true` | `false` stops estimating the cost of LLM calls that report none. See [COSTS.md](COSTS.md) |
| `REINCARN8_PRICES_FILE` | unset | A JSON file of your own prices, laid over the built-in list prices. Checked at startup. See [COSTS.md](COSTS.md#your-own-prices) |
| `REINCARN8_RETENTION_DAYS` | unset (keep forever) | Delete traces, with their spans, that started more than this many days ago. Checked hourly. `0` or unset keeps everything. See [Retention](#retention) |

`docker-compose.full.yml` reads two more variables:
- `POSTGRES_PASSWORD`, default `reincarn8`. Change it.
- `REINCARN8_PORT`, the host port, default `4000`.

The image never reads an `.env` file; `.dockerignore` keeps `.env` out of the build.

Without `MIGRATE_ON_START`, run the migrations yourself before you start a new version:

```bash
docker compose -f docker-compose.full.yml run --rm server npm run db:migrate
```

## Health checks

| Path | Authentication | Answers |
| --- | --- | --- |
| `GET /health` | none | Liveness: `200 {"status":"ok"}` while the process runs. It does not touch the database |
| `GET /healthz` | none | Readiness: `200 {"status":"ok"}` when the database answers within 2 seconds, else `503 {"status":"unavailable"}` |

Neither returns versions, error messages or configuration. The image's `HEALTHCHECK` uses `/healthz`.

## Revoking a key

An API key can read and write every trace in its project, so revoke one that leaks. Give the command the key's first 11 characters, which `keys:create` printed as its prefix. Never give it the whole key: npm prints the commands it runs, so the key would end up in your terminal and logs.

```bash
docker compose -f docker-compose.full.yml exec server npm run keys:revoke -- --prefix at_XXXXXXXX
```

It prints the project the key belonged to, and the key gets a 401 from the next request on. If no active key has that prefix, it exits with code 1. If several do, which is very unlikely, it revokes none of them unless you add `--all`. Then create a new key for the same project name.

## Backups

Everything Reincarn8 stores is in PostgreSQL: projects, API key hashes, traces and spans.

Back up with `pg_dump` inside the database container, then copy the file out. This works the same in bash and PowerShell. PowerShell's `>` would re-encode the binary dump.

```bash
docker compose -f docker-compose.full.yml exec postgres pg_dump -U postgres -d reincarn8 -Fc -f /tmp/reincarn8.dump
docker compose -f docker-compose.full.yml cp postgres:/tmp/reincarn8.dump ./reincarn8.dump
```

`-Fc` is the custom format, compressed. To restore, copy the file in and use `pg_restore`:

```bash
docker compose -f docker-compose.full.yml cp ./reincarn8.dump postgres:/tmp/reincarn8.dump
docker compose -f docker-compose.full.yml exec postgres pg_restore -U postgres -d reincarn8 --clean --if-exists /tmp/reincarn8.dump
```

If the backup comes from an older version, restart the server afterwards (`docker compose -f docker-compose.full.yml restart server`): it updates the restored tables as it starts.

API keys are stored as hashes, so a backup holds no usable key. It does hold every recorded prompt, input and output: protect it like the database itself.

## Retention

Traces keep their full prompts and responses, so the database grows for as long as agents send them. Reincarn8 keeps everything by default.

Set `REINCARN8_RETENTION_DAYS=30` to delete traces that started more than 30 days ago, with their spans:

- **When:** the server sweeps a minute after it starts, then every hour.
- **In batches:** it deletes at most 500 traces per transaction, oldest first, project by project.
- **With pauses:** after each batch it rests about as long as the batch took, to leave the disk to ingestion. Ingestion is still slower while a large sweep runs. That is mostly the first one, which deletes the whole backlog; after that, each sweep deletes about an hour's worth.
- **Never waits on ingestion:** a trace that a batch of spans is being written to at that moment is left for the next sweep.
- **Logging:** each sweep that deletes something logs one line, for example `Retention: deleted 1,234 traces and 12,340 spans started before 2026-11-15T12:00:00.000Z in 4.1 s.` A sweep that deletes nothing logs nothing.
- **Validation:** the value is checked at startup like the other settings. A value that is not a whole number of days from 0 to 36500 stops the server with one line.

To delete once, without the setting, use the prune command. It runs in the container too:

```bash
npm run traces:prune -- --older-than 90 --dry-run        # says what it would delete
npm run traces:prune -- --older-than 90                  # deletes it
npm run traces:prune -- --older-than 90 --project <id>   # one project only
```

It deletes in the same batches, with the same pauses.

`--project` takes a project's ID, which `npm run keys:create` prints when it makes a key for that project.

With Docker Compose, run it in the server container: `docker compose -f docker-compose.full.yml exec server npm run traces:prune -- --older-than 90`. On other platforms, run it in a shell on the running service, from the folder `/app/packages/server`.

What deletion means for the rest of Reincarn8:

- **Late spans:** a span that arrives for a trace after it was deleted starts that trace again, with only the spans that arrive from then on.
- **Replays:** a replay whose source trace was deleted keeps working. Its banner says the server no longer has the source and offers no comparison. A diff with a deleted trace is a 404, as for any trace the server does not have.
- **Disk space:** deleted rows free space for PostgreSQL to reuse, but the files do not shrink. Autovacuum reclaims the space for new traces. Only `VACUUM FULL` returns it to the operating system, and it locks the tables while it runs.

## Upgrading

1. **Back up first** (see Backups above).
2. **Pull the new version and rebuild:**

   ```bash
   git pull
   docker compose -f docker-compose.full.yml up -d --build
   ```

3. **Check the server's log.** With `MIGRATE_ON_START=1`, the new server applies its migrations before it listens. They run in transactions, so a failed migration leaves the database as it was, and the server does not start. To read the log:

   ```bash
   docker compose -f docker-compose.full.yml logs server
   ```

To go back to an older version:
- Restore the backup taken before the upgrade.
- Then run the older image.

Migrations are not reversible.

## Behind a reverse proxy

The compose file publishes the server on `127.0.0.1` only. To serve other machines, put a reverse proxy with TLS in front. API keys travel in the `Authorization` header, so never expose the server over plain HTTP.

Caddy, which gets certificates on its own:

```text
reincarn8.example.com {
    reverse_proxy 127.0.0.1:4000
}
```

nginx:

```nginx
server {
    listen 443 ssl;
    server_name reincarn8.example.com;
    # ssl_certificate and ssl_certificate_key here

    client_max_body_size 6m;   # above INGEST_MAX_BODY_BYTES

    location / {
        proxy_pass http://127.0.0.1:4000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

The server serves the UI and the API from the same origin, so no CORS setup is needed.

The server has no rate limiting. If others can reach it, limit requests in the reverse proxy.

## Platforms

These notes describe how the pieces map onto each platform. They have not been tested here.

- **Render**
  - Create a Web Service from this repository with the Docker runtime, so it builds the `Dockerfile`.
  - Add a Render PostgreSQL database and set `DATABASE_URL` to its internal connection string.
  - Set `MIGRATE_ON_START=1`.
  - Use `/healthz` as the health check path. Render sets `PORT`, and the server reads it.
- **Railway**
  - Deploy the repository; Railway builds the `Dockerfile`.
  - Add the PostgreSQL plugin and reference its `DATABASE_URL` in the service's variables.
  - Set `MIGRATE_ON_START=1`, and `/healthz` as the health check path.
- **Fly.io**
  - `fly launch` detects the `Dockerfile`. Set `internal_port = 4000` and a check on `/healthz` in `fly.toml`.
  - Create a Postgres database, attach it (`fly postgres attach`), which sets `DATABASE_URL`, and set `MIGRATE_ON_START=1` as a secret or env value.

On each platform, create keys with `npm run keys:create -- --project <name>` in a shell on the running service, from the folder `/app/packages/server`.
