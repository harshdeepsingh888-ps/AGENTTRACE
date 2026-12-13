import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { createAgentTrace, type Cassette } from "@agenttrace/sdk";

import { runAgent } from "../src/agent";
import { createFakeOpenAI } from "../src/fake-openai";
import { SKIP_REASON, startTestServer, TEST_DATABASE_URL, type TestServer } from "./harness";

/**
 * at.record builds its cassette in memory, without the server. This is
 * the contract: it is the cassette GET /v1/traces/:traceId/cassette
 * returns for the same run once stored, apart from when it was exported.
 */
describe("at.record and the server's cassette", { skip: TEST_DATABASE_URL === undefined ? SKIP_REASON : false }, () => {
  let server: TestServer;
  before(async () => {
    server = await startTestServer(TEST_DATABASE_URL ?? "");
  });
  after(async () => {
    await server.close();
  });

  test("at.record's cassette deep-equals the server's, apart from exportedAt", async () => {
    const at = createAgentTrace({ apiKey: server.apiKey, baseUrl: server.baseUrl });
    // The default weather API times out once: an error span, and a retry.
    const recorded = await at.record(() => runAgent(at, createFakeOpenAI()));
    await at.shutdown();
    assert.equal(recorded.outcome.ok, true);

    const stored = await server.getJson<Cassette>(`/v1/traces/${recorded.traceId}/cassette`);
    const { exportedAt: _local, ...local } = recorded.cassette;
    const { exportedAt: _stored, ...fromServer } = stored;
    assert.deepEqual(local, fromServer);
    assert.equal(stored.spans.some((span) => span.status === "error"), true);
  });
});
