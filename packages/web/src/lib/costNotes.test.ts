import { describe, expect, test } from "vitest";

import { cacheWriteSplit, COST_NOTES, costNoteText, costNoteTitle, pricingTerms } from "./costNotes";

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
