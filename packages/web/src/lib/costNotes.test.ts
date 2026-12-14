import { describe, expect, test } from "vitest";

import {
  cacheWriteSplit,
  COST_NOTES,
  costNoteText,
  costNoteTitle,
  isUnpricedCall,
  pricingTerms,
  unpricedCalls,
  unpricedCaution,
  unpricedReason,
  type CallCost,
} from "./costNotes";

const TIER = "agenttrace.llm.service_tier";
const SPEED = "agenttrace.llm.speed";
const WRITES = "gen_ai.usage.cache_creation.input_tokens";
const ANTHROPIC_5M = "anthropic.usage.cache_creation.ephemeral_5m_input_tokens";
const ANTHROPIC_1H = "anthropic.usage.cache_creation.ephemeral_1h_input_tokens";
const OPENAI_30M = "openai.usage.cache_creation.ttl_30m_input_tokens";
const OPENAI_12H = "openai.usage.cache_creation.ttl_12h_input_tokens";

describe("costNoteText", () => {
  test("says why in a few words, for every reason the server gives", () => {
    expect(COST_NOTES.map((note) => costNoteText(note))).toEqual([
      "no model named",
      "a token count is missing",
      "a cache token count is malformed",
      "cache tokens exceed the input",
      "no list price for this model",
      "the service tier or speed is malformed",
      "no list price for this tier or speed",
      "no list price for a prompt this long",
      "no list price for cache reads",
      "no list price for cache writes",
      "the estimate is too large",
    ]);
  });

  test("names the tier or speed the span asked for, once its attributes are there", () => {
    expect(costNoteText("tier_unpriced", { [TIER]: "priority" })).toBe("no list price for the priority tier");
    expect(costNoteText("tier_unpriced", { [SPEED]: "fast" })).toBe("no list price at fast speed");
    expect(costNoteText("tier_unpriced", { [TIER]: "priority", [SPEED]: "fast" })).toBe(
      "no list price for the priority tier at fast speed",
    );
    // Standard values say nothing; a long client-sent value is cut short.
    expect(costNoteText("tier_unpriced", { [TIER]: "default", [SPEED]: "turbo" })).toBe("no list price at turbo speed");
    expect(costNoteText("tier_unpriced", { [TIER]: "x".repeat(100) })).toBe(
      `no list price for the ${"x".repeat(39)}… tier`,
    );
    expect(costNoteText("tier_unpriced", {})).toBe("no list price for this tier or speed");
    // "default" is a standard tier, not a standard speed.
    expect(costNoteText("tier_unpriced", { [SPEED]: "default" })).toBe("no list price at default speed");
    // Only tier_unpriced reads them.
    expect(costNoteText("unknown_model", { [TIER]: "priority" })).toBe("no list price for this model");
  });

  test("a reason a newer server added still reads as no estimate", () => {
    expect(costNoteText("some_new_reason")).toBe("no estimate");
    expect(costNoteText("constructor")).toBe("no estimate");
    expect(costNoteTitle("some_new_reason")).toBe("No cost estimate (some_new_reason).");
  });

  test("the tooltip says it in a sentence", () => {
    expect(costNoteTitle("cache_exceeds_input")).toBe(
      "No cost estimate. The cache reads and writes add up to more than the input tokens, which should include them.",
    );
  });
});

describe("pricingTerms", () => {
  test("the non-standard tier and speed, never a standard one or a value that is not text", () => {
    expect(pricingTerms({ [TIER]: "priority" })).toEqual(["priority"]);
    expect(pricingTerms({ [SPEED]: "fast" })).toEqual(["fast"]);
    expect(pricingTerms({ [TIER]: "default", [SPEED]: "standard" })).toEqual([]);
    expect(pricingTerms({ [TIER]: 1, [SPEED]: null })).toEqual([]);
    expect(pricingTerms({})).toEqual([]);
    expect(pricingTerms(undefined)).toEqual([]);
  });
});

describe("cacheWriteSplit", () => {
  test("the writes by lifetime, Anthropic's and OpenAI's", () => {
    expect(cacheWriteSplit({ [WRITES]: 1000, [ANTHROPIC_5M]: 600, [ANTHROPIC_1H]: 400 })).toBe(
      "writes: 600 × 5m, 400 × 1h",
    );
    expect(cacheWriteSplit({ [WRITES]: 2500, [OPENAI_30M]: 0, [OPENAI_12H]: 2500 })).toBe("writes: 2,500 × 12h");
  });

  test("none when the estimate did not price the writes by lifetime", () => {
    // Parts that do not add up to the writes: every write paid the longest-lived price.
    expect(cacheWriteSplit({ [WRITES]: 1000, [ANTHROPIC_5M]: 600, [ANTHROPIC_1H]: 300 })).toBeNull();
    // Half a pair, a part that is not a count, no writes.
    expect(cacheWriteSplit({ [WRITES]: 1000, [ANTHROPIC_5M]: 1000 })).toBeNull();
    expect(cacheWriteSplit({ [WRITES]: 1000, [ANTHROPIC_5M]: "600", [ANTHROPIC_1H]: 400 })).toBeNull();
    expect(cacheWriteSplit({ [ANTHROPIC_5M]: 0, [ANTHROPIC_1H]: 0 })).toBeNull();
    // Both providers' pairs adding up: the server used neither.
    expect(
      cacheWriteSplit({ [WRITES]: 10, [ANTHROPIC_5M]: 5, [ANTHROPIC_1H]: 5, [OPENAI_30M]: 10, [OPENAI_12H]: 0 }),
    ).toBeNull();
    expect(cacheWriteSplit(undefined)).toBeNull();
  });
});

describe("unpricedCalls", () => {
  test("how many LLM calls the total leaves out, and the most common reason", () => {
    const counts = { llmSpanCount: 27, unpricedLlmSpanCount: 3, unpricedCostNote: "unknown_model" };
    expect(unpricedCalls(counts)).toEqual({
      text: "3 of 27 LLM calls unpriced",
      title:
        "3 of 27 LLM calls have token counts but no cost, so the total leaves them out. Most often: no list price for this model.",
    });
    expect(unpricedCalls(counts, true)?.text).toBe("3 unpriced");
  });

  test("one call, a reason a newer server added, and calls stored without a note", () => {
    expect(unpricedCalls({ llmSpanCount: 1, unpricedLlmSpanCount: 1, unpricedCostNote: "tier_unpriced" })).toEqual({
      text: "1 of 1 LLM call unpriced",
      title:
        "1 of 1 LLM call has token counts but no cost, so the total leaves it out. Why: no list price for this tier or speed.",
    });
    expect(unpricedCalls({ llmSpanCount: 2, unpricedLlmSpanCount: 2, unpricedCostNote: "a_newer_reason" })?.title).toBe(
      "2 of 2 LLM calls have token counts but no cost, so the total leaves them out. Most often: no estimate.",
    );
    expect(unpricedCalls({ llmSpanCount: 1200, unpricedLlmSpanCount: 1100, unpricedCostNote: null })).toEqual({
      text: "1,100 of 1,200 LLM calls unpriced",
      title: "1,100 of 1,200 LLM calls have token counts but no cost, so the total leaves them out.",
    });
  });

  test("nothing when every call is priced, or the server does not count them", () => {
    expect(unpricedCalls({ llmSpanCount: 27, unpricedLlmSpanCount: 0, unpricedCostNote: null })).toBeNull();
    expect(unpricedCalls({})).toBeNull();
  });
});

describe("isUnpricedCall", () => {
  const call: CallCost = { kind: "llm", costUsd: null, inputTokens: 120, outputTokens: 30, costNote: null, replayMode: null };

  test("a call the trace's cost leaves out: with a note, or stored before notes or with estimation off", () => {
    expect(isUnpricedCall({ ...call, costNote: "unknown_model" })).toBe(true);
    expect(isUnpricedCall(call)).toBe(true);
    expect(isUnpricedCall({ ...call, replayMode: "live" })).toBe(true);
    expect(isUnpricedCall({ ...call, inputTokens: null })).toBe(true);
  });

  test("not a priced call, a call with no token counts, another kind of span, or a replay step that made no call", () => {
    expect(isUnpricedCall({ ...call, costUsd: 0.0012 })).toBe(false);
    expect(isUnpricedCall({ ...call, costUsd: 0 })).toBe(false);
    expect(isUnpricedCall({ ...call, inputTokens: null, outputTokens: null })).toBe(false);
    expect(isUnpricedCall({ ...call, kind: "tool" })).toBe(false);
    expect(isUnpricedCall({ ...call, replayMode: "cached" })).toBe(false);
    expect(isUnpricedCall({ ...call, replayMode: "blocked" })).toBe(false);
    // Any replay mode but "live" is a step that made no call, a JSON null (sent as "null") included.
    expect(isUnpricedCall({ ...call, replayMode: "null" })).toBe(false);
  });

  test("a server that does not send replayMode: only the spans with a note", () => {
    const { replayMode: _replayMode, ...older } = call;
    expect(isUnpricedCall(older)).toBe(false);
    expect(isUnpricedCall({ ...older, costNote: "tier_unpriced" })).toBe(true);
    expect(isUnpricedCall({ ...older, costNote: undefined })).toBe(false);
  });

  test("its reason, in the span panel's short words", () => {
    expect(unpricedReason({ costNote: "unknown_model" })).toBe("no list price for this model");
    expect(unpricedReason({ costNote: "tier_unpriced" })).toBe("no list price for this tier or speed");
    expect(unpricedReason({ costNote: "a_newer_reason" })).toBe("no estimate");
    expect(unpricedReason({ costNote: null })).toBe("no cost recorded");
    expect(unpricedReason({})).toBe("no cost recorded");
  });
});

describe("unpricedCaution", () => {
  const counts = (unpricedLlmSpanCount: number) => ({ llmSpanCount: 9, unpricedLlmSpanCount, unpricedCostNote: null });

  test("how many LLM calls the two totals leave out, and on which side", () => {
    expect(unpricedCaution(counts(2), counts(1))).toBe("The totals leave out 3 LLM calls with no price (2 in base, 1 in head).");
    expect(unpricedCaution(counts(2), counts(0))).toBe("The totals leave out 2 LLM calls with no price (in base).");
    expect(unpricedCaution(counts(0), counts(1))).toBe("The totals leave out 1 LLM call with no price (in head).");
    expect(unpricedCaution(counts(1200), counts(0))).toBe("The totals leave out 1,200 LLM calls with no price (in base).");
  });

  test("nothing when neither total leaves a call out, or the server does not count them", () => {
    expect(unpricedCaution(counts(0), counts(0))).toBeNull();
    expect(unpricedCaution({}, {})).toBeNull();
  });
});
