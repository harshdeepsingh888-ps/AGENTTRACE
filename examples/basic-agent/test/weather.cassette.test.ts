import assert from "node:assert/strict";
import test from "node:test";

import { createAgentTrace } from "@agenttrace/sdk";
import { cassetteTest } from "@agenttrace/sdk/testing";

import { createFixedWeatherApi, runAgent } from "../src/agent";
import { createFakeOpenAI } from "../src/fake-openai";

// The weather agent as a test: its recorded run, test/cassettes/
// weather.cassette.json, is replayed offline and must still match. After
// an intended change, record it again: npm run record -w examples/basic-agent

test("the weather agent still does what its cassette recorded", async () => {
  // No API key and no server: the cassette is all the test needs.
  const at = createAgentTrace({ enabled: false });
  const { value, recorded, replay } = await cassetteTest({
    agentTrace: at,
    cassette: "test/cassettes/weather.cassette.json",
    run: () => runAgent(at, createFakeOpenAI(), { weatherApi: createFixedWeatherApi() }),
  });

  assert.match(value.answer, /umbrella/i);
  if (!recorded) {
    // Both model calls and the tool came from the cassette.
    assert.deepEqual(replay?.calls, { cached: 3, live: 1, blocked: 0 });
  }
});
