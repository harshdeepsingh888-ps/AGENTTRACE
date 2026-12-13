import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import Anthropic from "@anthropic-ai/sdk";

import { wrapAnthropic } from "../src/index";
import { TOOL_INPUT_JSON_KEY } from "../src/llm/anthropic";
import type { Cassette } from "../src/replay/types";
import { createTestTrace } from "./helpers/test-trace";

/**
 * fixtures/contract/anthropic-stream-span.json: a streamed Anthropic call
 * whose tool input text has spacing, 1.0 and keys out of order. The Python
 * SDK's test_replay_llm.py replays the same file and expects the same text.
 */
const FIXTURE = join(__dirname, "..", "..", "..", "fixtures", "contract", "anthropic-stream-span.json");
const STREAMED_TEXT = '{ "unit" : "celsius",  "city":"Paris" , "days": 1.0 }';

test("the Anthropic stream contract fixture replays its tool input text byte for byte", async () => {
  const cassette = JSON.parse(readFileSync(FIXTURE, "utf8")) as Cassette;
  const llm = cassette.spans[1];
  assert.ok(llm !== undefined && llm.kind === "llm");

  const { at } = createTestTrace();
  let requests = 0;
  const client = wrapAnthropic(
    new Anthropic({
      apiKey: "sk-ant-contract",
      baseURL: "http://anthropic.test",
      maxRetries: 0,
      fetch: async () => {
        requests += 1;
        throw new Error("a replayed call must not reach the network");
      },
    }),
    { agentTrace: at },
  );
  const params = llm.input as unknown as Anthropic.MessageCreateParamsStreaming;

  const result = await at.replay({ cassette }, () =>
    at.trace("agent", async () => {
      const stream = client.messages.stream(params);
      const deltas: string[] = [];
      const starts: unknown[] = [];
      for await (const event of stream) {
        if (event.type === "content_block_start") {
          starts.push(event.content_block);
        } else if (event.type === "content_block_delta" && event.delta.type === "input_json_delta") {
          deltas.push(event.delta.partial_json);
        }
      }
      return { deltas, starts, message: await stream.finalMessage() };
    }),
  );

  assert.ok(result.outcome.ok, String(!result.outcome.ok && result.outcome.error));
  assert.deepEqual(result.divergences, []);
  assert.equal(requests, 0);
  const { deltas, starts, message } = result.outcome.value;
  assert.deepEqual(deltas, [STREAMED_TEXT]);
  assert.equal(Buffer.from(deltas[0] ?? "").toString("hex"), Buffer.from(STREAMED_TEXT).toString("hex"));
  const tool = message.content[1];
  assert.ok(tool !== undefined && tool.type === "tool_use");
  assert.deepEqual(tool.input, { unit: "celsius", city: "Paris", days: 1 });
  for (const block of [...starts, ...message.content]) {
    assert.ok(!Object.prototype.hasOwnProperty.call(block, TOOL_INPUT_JSON_KEY));
  }
});
