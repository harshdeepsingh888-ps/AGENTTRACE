import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";

import { wrapAnthropic, wrapOpenAI } from "../src/index";
import {
  CACHE_CREATION_1H_TOKENS_ATTRIBUTE,
  CACHE_CREATION_5M_TOKENS_ATTRIBUTE,
  CACHE_CREATION_TOKENS_ATTRIBUTE,
  CACHE_READ_TOKENS_ATTRIBUTE,
  OPENAI_CACHE_CREATION_12H_TOKENS_ATTRIBUTE,
  OPENAI_CACHE_CREATION_30M_TOKENS_ATTRIBUTE,
  SERVICE_TIER_ATTRIBUTE,
  SPEED_ATTRIBUTE,
} from "../src/llm/common";
import type { AgentTrace, ExportedSpan } from "../src/types";
import { toCassette } from "./helpers/cassette";
import { createTestTrace } from "./helpers/test-trace";

/**
 * fixtures/contract/llm-usage.json: provider replies and the llm span
 * both SDKs must record for them. python/tests/test_contract_llm_usage.py
 * runs the same cases. Each reply goes through the real openai or
 * @anthropic-ai/sdk client (a fake fetch answers it), so the usage field
 * paths are the ones the real client hands back; the call is then
 * replayed with no network, and the served usage must carry the same
 * cached token counts, cache split, service tier and speed.
 */

/** Attributes a served call's span must not have: it spent nothing, so there is nothing to price. */
const USAGE_DETAIL_ATTRIBUTES = [
  CACHE_READ_TOKENS_ATTRIBUTE,
  CACHE_CREATION_TOKENS_ATTRIBUTE,
  CACHE_CREATION_5M_TOKENS_ATTRIBUTE,
  CACHE_CREATION_1H_TOKENS_ATTRIBUTE,
  OPENAI_CACHE_CREATION_30M_TOKENS_ATTRIBUTE,
  OPENAI_CACHE_CREATION_12H_TOKENS_ATTRIBUTE,
  SERVICE_TIER_ATTRIBUTE,
  SPEED_ATTRIBUTE,
];

const FIXTURE = join(__dirname, "..", "..", "..", "fixtures", "contract", "llm-usage.json");

interface UsageCase {
  name: string;
  api: "openai.chat" | "openai.responses" | "anthropic.messages";
  request: Record<string, unknown>;
  reply: { json: unknown } | { sse: unknown[] };
  expected: {
    provider: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    attributes: Record<string, unknown>;
  };
  servedUsage: Record<string, unknown>;
  servedUsageAbsent: string[];
  /** OpenAI: the service_tier of the served response (or last chunk); null: it has none. */
  servedServiceTier?: string | null;
}

/** What the client handed back: the usage, and OpenAI's service_tier (Anthropic's is in usage). */
interface ClientUsage {
  usage: unknown;
  serviceTier?: unknown;
}

const cases = (JSON.parse(readFileSync(FIXTURE, "utf8")) as { cases: UsageCase[] }).cases;

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function replyFetch(usageCase: UsageCase): Fetch {
  return async () => {
    const { reply } = usageCase;
    if ("json" in reply) {
      return new Response(JSON.stringify(reply.json), { status: 200, headers: { "content-type": "application/json" } });
    }
    const anthropicEvents = usageCase.api === "anthropic.messages";
    const text =
      reply.sse
        .map((event) => {
          const name = anthropicEvents ? `event: ${(event as { type: string }).type}\n` : "";
          return `${name}data: ${JSON.stringify(event)}\n\n`;
        })
        .join("") + (usageCase.api === "openai.chat" ? "data: [DONE]\n\n" : "");
    return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
}

const noNetwork: Fetch = async () => {
  throw new Error("a replayed call must not reach the network");
};

type Record_ = Record<string, unknown>;

/** Makes the case's call through a wrapped real client; returns the usage the client handed back. */
async function callAndReadUsage(usageCase: UsageCase, fetch: Fetch, at: AgentTrace): Promise<ClientUsage> {
  const { api, request } = usageCase;
  const streaming = request.stream === true;
  if (api === "anthropic.messages") {
    const client = wrapAnthropic(
      new Anthropic({ apiKey: "sk-ant-usage", baseURL: "http://anthropic.test", fetch, maxRetries: 0 }),
      { agentTrace: at },
    );
    if (!streaming) {
      const message = await client.messages.create(request as unknown as Anthropic.MessageCreateParamsNonStreaming);
      return { usage: message.usage };
    }
    const stream = await client.messages.create(request as unknown as Anthropic.MessageCreateParamsStreaming);
    const usage: Record_ = {};
    for await (const event of stream) {
      if (event.type === "message_start") {
        Object.assign(usage, event.message.usage);
      } else if (event.type === "message_delta") {
        Object.assign(usage, event.usage);
      }
    }
    return { usage };
  }

  const client = wrapOpenAI(
    new OpenAI({ apiKey: "sk-usage", baseURL: "http://openai.test/v1", fetch, maxRetries: 0 }),
    { agentTrace: at },
  );
  if (api === "openai.chat") {
    if (!streaming) {
      const completion = await client.chat.completions.create(
        request as unknown as OpenAI.ChatCompletionCreateParamsNonStreaming,
      );
      return { usage: completion.usage, serviceTier: completion.service_tier };
    }
    const stream = await client.chat.completions.create(
      request as unknown as OpenAI.ChatCompletionCreateParamsStreaming,
    );
    let usage: unknown;
    let serviceTier: unknown;
    for await (const chunk of stream) {
      usage = chunk.usage ?? usage;
      serviceTier = chunk.service_tier ?? serviceTier;
    }
    return { usage, serviceTier };
  }
  if (!streaming) {
    const response = await client.responses.create(
      request as unknown as OpenAI.Responses.ResponseCreateParamsNonStreaming,
    );
    return { usage: response.usage, serviceTier: response.service_tier };
  }
  const stream = await client.responses.create(request as unknown as OpenAI.Responses.ResponseCreateParamsStreaming);
  let completed: OpenAI.Responses.Response | undefined;
  for await (const event of stream) {
    if (event.type === "response.completed") {
      completed = event.response;
    }
  }
  return { usage: completed?.usage, serviceTier: completed?.service_tier };
}

function llmSpan(spans: readonly ExportedSpan[], traceId?: string): ExportedSpan {
  const llm = spans.filter((span) => span.kind === "llm" && (traceId === undefined || span.traceId === traceId));
  assert.equal(llm.length, 1, `expected one llm span, got ${llm.length}`);
  return llm[0] as ExportedSpan;
}

/** `actual` has every key of `expected`, nested objects compared the same way. */
function assertIncludes(actual: unknown, expected: Record_, path = "usage"): void {
  assert.ok(typeof actual === "object" && actual !== null, `${path} is not an object`);
  for (const [key, value] of Object.entries(expected)) {
    const got: unknown = (actual as Record_)[key];
    if (typeof value === "object" && value !== null) {
      assertIncludes(got, value as Record_, `${path}.${key}`);
    } else {
      assert.equal(got, value, `${path}.${key}`);
    }
  }
}

for (const usageCase of cases) {
  test(`llm usage contract: ${usageCase.name}`, async () => {
    const recorder = createTestTrace();
    await recorder.at.trace("agent", () => callAndReadUsage(usageCase, replyFetch(usageCase), recorder.at));
    const recordedSpans = await recorder.sent();
    const span = llmSpan(recordedSpans);
    const { expected } = usageCase;
    assert.equal(span.provider, expected.provider);
    assert.equal(span.model, expected.model);
    assert.equal(span.inputTokens, expected.inputTokens);
    assert.equal(span.outputTokens, expected.outputTokens);
    assert.deepEqual(span.attributes ?? {}, expected.attributes);

    // Replayed: the call is served from the recording, with the same cache counts.
    const replayer = createTestTrace();
    const result = await replayer.at.replay({ cassette: toCassette(recordedSpans) }, () =>
      replayer.at.trace("agent", () => callAndReadUsage(usageCase, noNetwork, replayer.at)),
    );
    assert.ok(result.outcome.ok, String(!result.outcome.ok && result.outcome.error));
    assert.equal(result.calls.cached, 1);
    const served = result.outcome.value.usage;
    assertIncludes(served, usageCase.servedUsage);
    for (const key of usageCase.servedUsageAbsent) {
      // A dotted key names a nested field.
      const value = key.split(".").reduce<unknown>((at, part) => (at as Record_ | undefined)?.[part], served);
      assert.equal(value, undefined, `served usage has ${key}`);
    }
    if (usageCase.servedServiceTier !== undefined) {
      assert.equal(result.outcome.value.serviceTier ?? null, usageCase.servedServiceTier, "served service_tier");
    }
    // The served call's own span spent nothing: no tokens, and none of the details that price them.
    const replayed = llmSpan(await replayer.sent(), result.traceId);
    assert.equal(replayed.inputTokens, undefined);
    assert.equal(replayed.outputTokens, undefined);
    for (const key of USAGE_DETAIL_ATTRIBUTES) {
      assert.equal(replayed.attributes?.[key], undefined, key);
    }
  });
}
