import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import Anthropic from "@anthropic-ai/sdk";
import { createAgentTrace, wrapAnthropic, type AgentTrace } from "@agenttrace/sdk";

import type { SpanDetail, TraceOutline } from "../../../packages/server/src/modules/tracing/types";
import { SKIP_REASON, startTestServer, TEST_DATABASE_URL, type TestServer } from "./harness";

/**
 * A streamed Anthropic tool call, recorded through the real
 * @anthropic-ai/sdk client into PostgreSQL and replayed from the server.
 * The model's tool input text has spaces, 1.0, 2.50, 1e2 and keys out of
 * order: parsing it and writing it out again changes every one of them.
 */
const TOOL_INPUT_JSON = '{"city": "Oslo",  "temp": 1.0, "z": 1, "a": [2.50, {"y": 0, "b": 1e2}]}';
/** As the API streams it: cut in the middle of strings and numbers. */
const PIECES = ['{"city": "Os', 'lo",  "temp": 1.', '0, "z": 1, "a": [2.5', '0, {"y": 0, "b": 1e', "2}]}"];

const MODEL = "claude-test-model";

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** A fetch that answers with `replies` in turn, and counts the calls. */
function fakeApi(...replies: Array<() => Response>): { fetch: Fetch; calls: () => number } {
  let calls = 0;
  return {
    fetch: async () => {
      calls += 1;
      const reply = replies.shift();
      if (reply === undefined) {
        throw new Error("no reply left: a served call must not reach the network");
      }
      return reply();
    },
    calls: () => calls,
  };
}

function toolCallStream(): Response {
  const events: Array<Record<string, unknown>> = [
    {
      type: "message_start",
      message: {
        id: "msg_tool",
        type: "message",
        role: "assistant",
        model: MODEL,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 21, output_tokens: 1 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "get_weather", input: {} } },
    ...PIECES.map((partial_json) => ({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json },
    })),
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 17 } },
    { type: "message_stop" },
  ];
  const text = events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function finalAnswer(): Response {
  const message = {
    id: "msg_answer",
    type: "message",
    role: "assistant",
    model: MODEL,
    content: [{ type: "text", text: "It is 14°C in Oslo." }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 40, output_tokens: 9 },
  };
  return new Response(JSON.stringify(message), { status: 200, headers: { "content-type": "application/json" } });
}

/**
 * An agent that keeps the tool input as the model streamed it: it hands
 * the raw text to the tool and quotes it in the next prompt.
 */
async function weatherAgent(at: AgentTrace, client: Anthropic): Promise<{ inputJson: string; answer: string }> {
  const lookup = at.wrap(async (inputJson: string) => `14°C for ${inputJson.length} bytes of input`, {
    name: "get_weather",
    kind: "tool",
  });
  return at.trace("weather-agent", async () => {
    const question = { role: "user" as const, content: "Do I need an umbrella in Oslo?" };
    const stream = await client.messages.create({ model: MODEL, max_tokens: 256, messages: [question], stream: true });
    let inputJson = "";
    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "input_json_delta") {
        inputJson += event.delta.partial_json;
      }
    }
    const weather = await lookup(inputJson);
    const reply = await client.messages.create({
      model: MODEL,
      max_tokens: 256,
      messages: [question, { role: "user", content: `get_weather(${inputJson}) returned ${weather}` }],
    });
    const first = reply.content[0];
    return { inputJson, answer: first?.type === "text" ? first.text : "" };
  });
}

function anthropic(fetch: Fetch): Anthropic {
  return new Anthropic({ apiKey: "sk-ant-e2e-test", baseURL: "http://anthropic.test", fetch, maxRetries: 0 });
}

describe("Anthropic tool input through PostgreSQL and replay", { skip: TEST_DATABASE_URL === undefined ? SKIP_REASON : false }, () => {
  let server: TestServer;

  before(async () => {
    server = await startTestServer(TEST_DATABASE_URL ?? "");
  });

  after(async () => {
    await server?.close();
  });

  test("a streamed tool input comes back byte for byte, so text built from it still matches", async () => {
    assert.equal(PIECES.join(""), TOOL_INPUT_JSON);

    const recorder = createAgentTrace({ apiKey: server.apiKey, baseUrl: server.baseUrl });
    const recordingApi = fakeApi(toolCallStream, finalAnswer);
    const recorded = await weatherAgent(recorder, wrapAnthropic(anthropic(recordingApi.fetch), { agentTrace: recorder }));
    await recorder.flush();
    const { droppedSpans } = recorder.stats();
    await recorder.shutdown();
    assert.equal(droppedSpans, 0);
    assert.equal(recorded.inputJson, TOOL_INPUT_JSON);

    const traces = await server.getJson<{ traces: Array<{ traceId: string; name: string }> }>("/v1/traces?q=weather-agent");
    const traceId = traces.traces[0]?.traceId ?? "";
    const outline = await server.getJson<TraceOutline>(`/v1/traces/${traceId}?payloads=false`);
    const [chat, tool, answer] = outline.spans[0]?.children ?? [];
    assert.deepEqual(
      [chat?.kind, tool?.kind, answer?.kind],
      ["llm", "tool", "llm"],
    );

    // Stored and served back by PostgreSQL as the model sent it.
    const { span: stored } = await server.getJson<{ span: SpanDetail }>(
      `/v1/traces/${traceId}/spans/${chat?.spanId ?? ""}`,
    );
    assert.deepEqual(stored.output, {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "toolu_1",
          name: "get_weather",
          input: { city: "Oslo", temp: 1, z: 1, a: [2.5, { y: 0, b: 100 }] },
          "agenttrace.input_json": TOOL_INPUT_JSON,
        },
      ],
    });

    // Replay from the second call: the stream and the tool are served from
    // the recording, the second call runs live.
    const replayer = createAgentTrace({ apiKey: server.apiKey, baseUrl: server.baseUrl });
    const replayApi = fakeApi(finalAnswer);
    const result = await replayer.replay({ sourceTraceId: traceId, fromSpanId: answer?.spanId ?? "" }, () =>
      weatherAgent(replayer, wrapAnthropic(anthropic(replayApi.fetch), { agentTrace: replayer })),
    );
    await replayer.shutdown();

    assert.equal(replayApi.calls(), 1, "only the call at the replay point reaches the network");
    assert.ok(result.outcome.ok, String(result.outcome.ok ? "" : result.outcome.error));
    assert.equal(result.outcome.value.inputJson, TOOL_INPUT_JSON);
    assert.equal(result.outcome.value.answer, "It is 14°C in Oslo.");
    assert.deepEqual(result.divergences, []);
    assert.equal(result.inputsVerified, true);
    assert.deepEqual(
      result.steps.map((step) => [step.kind, step.name, step.mode]),
      [
        ["agent", "weather-agent", "live"],
        ["llm", `chat ${MODEL}`, "cached"],
        ["tool", "get_weather", "cached"],
        ["llm", `chat ${MODEL}`, "live"],
      ],
    );
  });
});
