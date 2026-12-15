# syntax=docker/dockerfile:1
#
# The AgentTrace server, with the web UI, on Node 22:
#   docker build -t agenttrace .
# Run it with docker-compose.full.yml, or see docs/SELF_HOSTING.md.

# Build: every workspace's dependencies, then the server and the UI.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/sdk/package.json packages/sdk/
COPY packages/cli/package.json packages/cli/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
COPY examples/basic-agent/package.json examples/basic-agent/
COPY examples/study-agent/package.json examples/study-agent/
RUN npm ci --no-audit --no-fund
COPY packages/server packages/server
COPY packages/web packages/web
RUN npm run build -w @agenttrace/server -w @agenttrace/web

# Run: the server's production dependencies, its compiled code, the
# migrations and the built UI. No dev tools, no sources, no .env.
FROM node:22-slim
ENV NODE_ENV=production \
    PORT=4000
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/sdk/package.json packages/sdk/
COPY packages/cli/package.json packages/cli/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
COPY examples/basic-agent/package.json examples/basic-agent/
COPY examples/study-agent/package.json examples/study-agent/
RUN npm ci --omit=dev --workspace @agenttrace/server --no-audit --no-fund \
 && npm cache clean --force
COPY packages/server/migrations packages/server/migrations
COPY --from=build /app/packages/server/dist packages/server/dist
COPY --from=build /app/packages/web/dist packages/web/dist

WORKDIR /app/packages/server
# tsx is a dev tool and is not installed here: the admin scripts run the
# compiled code, so `npm run keys:create -- --project x` and
# `npm run traces:prune -- --older-than 30` work as in a checkout.
RUN npm pkg set "scripts.keys:create=node dist/scripts/create-key.js" \
                "scripts.traces:prune=node dist/scripts/prune-traces.js" \
                "scripts.db:migrate=node dist/config/migrate.js" \
                "scripts.start=node dist/server.js"

USER node
EXPOSE 4000
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/server.js"]
