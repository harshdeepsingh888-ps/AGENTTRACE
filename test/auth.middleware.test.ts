import assert from "node:assert/strict";
import { once } from "node:events";
import test, { type TestContext } from "node:test";

import express from "express";

import { errorHandler } from "../src/middleware/error.middleware";
import { createApiKeyAuth, requireProjectId } from "../src/modules/auth/auth.middleware";

const VALID_KEY = `at_${"k".repeat(43)}`;

async function startServer(
  t: TestContext,
  build: (app: express.Express) => void,
): Promise<(headers?: Record<string, string>) => Promise<Response>> {
  const app = express();
  build(app);
  app.use(errorHandler);

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected a TCP address");
  }

  return (headers = {}) => fetch(`http://127.0.0.1:${address.port}/whoami`, { headers });
}

function startGuardedServer(t: TestContext, lookups: string[] = []) {
  return startServer(t, (app) => {
    app.get(
      "/whoami",
      createApiKeyAuth({
        findProjectIdByApiKey: async (key) => {
          lookups.push(key);
          return key === VALID_KEY ? "project-a" : null;
        },
      }),
      (request, response) => {
        response.json({ projectId: requireProjectId(request) });
      },
    );
  });
}

test("a valid key attaches its project to the request", async (t) => {
  const request = await startGuardedServer(t);

  const response = await request({ authorization: `Bearer ${VALID_KEY}` });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { projectId: "project-a" });
});

test("a missing or non-Bearer Authorization header is a 401 without a lookup", async (t) => {
  const lookups: string[] = [];
  const request = await startGuardedServer(t, lookups);

  const headerSets: Array<Record<string, string>> = [
    {},
    { authorization: `Basic ${VALID_KEY}` },
    { authorization: "Bearer" },
  ];
  for (const headers of headerSets) {
    const response = await request(headers);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("www-authenticate"), 'Bearer realm="agenttrace"');
    assert.deepEqual(await response.json(), {
      error: {
        code: "UNAUTHORIZED",
        message: 'Missing API key: send "Authorization: Bearer <api key>"',
      },
    });
  }

  assert.deepEqual(lookups, []);
});

test("an unknown or revoked key is a 401 with one message for both", async (t) => {
  const request = await startGuardedServer(t);

  const response = await request({ authorization: `Bearer at_${"x".repeat(43)}` });

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), {
    error: { code: "UNAUTHORIZED", message: "Invalid or revoked API key" },
  });
});

test("requireProjectId on a route without the auth middleware is a 500, not a default project", async (t) => {
  t.mock.method(console, "error", () => {});
  const request = await startServer(t, (app) => {
    app.get("/whoami", (req, response) => {
      response.json({ projectId: requireProjectId(req) });
    });
  });

  const response = await request();

  assert.equal(response.status, 500);
});
