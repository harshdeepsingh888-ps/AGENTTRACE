import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import {
  CACHE_CREATION_ATTRIBUTE,
  CACHE_READ_ATTRIBUTE,
  CACHE_WRITE_SPLITS,
  REPLAY_MODE_ATTRIBUTE,
  SERVICE_TIER_ATTRIBUTE,
  SPEED_ATTRIBUTE,
  computeCost,
  createCostEstimator,
  createPriceIndex,
  estimateSpanCost,
  explainSpanCost,
  normalizeProvider,
  pricingTier,
  type TokenUsage,
} from "../src/modules/pricing/estimate";
import {
  BUILT_IN_PRICES,
  PriceTableError,
  mergePriceTables,
  parsePriceTable,
  type PriceEntry,
} from "../src/modules/pricing/price-table";
import { describePricing, loadPricing, parseEstimateCosts } from "../src/modules/pricing/pricing.config";
import { COST_NOTES, type CostNote, type IngestSpan } from "../src/modules/tracing/types";
import type { JsonObject } from "../src/shared/json";

const OFFICIAL_SOURCES: Record<string, string> = {
  anthropic: "https://platform.claude.com/docs/en/about-claude/pricing",
  openai: "https://developers.openai.com/api/docs/pricing",
};

const index = createPriceIndex(BUILT_IN_PRICES.models);

function entry(provider: string | null, model: string): PriceEntry {
  const found = index.find(provider, model);
  assert.ok(found, `${provider ?? "(no provider)"} ${model} has a price`);
  return found;
}

function usage(inputTokens: number, outputTokens: number, cacheReadTokens = 0, cacheWriteTokens = 0): TokenUsage {
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
}

function llmSpan(overrides: Partial<IngestSpan> = {}, attributes: JsonObject = {}): IngestSpan {
  return {
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    spanId: "00f067aa0ba902b7",
    parentSpanId: null,
    name: "chat",
    kind: "llm",
    status: "ok",
    startTime: "2026-01-01T00:00:00.000Z",
    endTime: "2026-01-01T00:00:01.000Z",
    sequence: null,
    error: null,
    model: "gpt-4o-mini",
    provider: "openai",
    inputTokens: 166,
    outputTokens: 39,
    costUsd: null,
    costSource: null,
    costNote: null,
    attributes,
    ...overrides,
  };
}

// The built-in table

test("the built-in table: official sources, a check date on every entry, and the two providers only", () => {
  assert.match(BUILT_IN_PRICES.tableDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(BUILT_IN_PRICES.models.length >= 50, "every current text model of both pages");
  for (const price of BUILT_IN_PRICES.models) {
    const label = `${price.provider} ${price.model}`;
    assert.equal(price.source, OFFICIAL_SOURCES[price.provider], `${label}: source`);
    assert.equal(price.verifiedOn, BUILT_IN_PRICES.tableDate, `${label}: verifiedOn`);
  }
});

test("the built-in table has the models the examples use, at their list prices", () => {
  assert.deepEqual(
    [entry("openai", "gpt-4o-mini")].map(({ input, output, cacheRead, cacheWrite }) => ({ input, output, cacheRead, cacheWrite })),
    // A cache write pays the input price: gpt-4o-mini has no cache-write charge.
    [{ input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 }],
  );
  assert.equal(entry("openai", "gpt-4o").input, 2.5);
  assert.equal(entry("anthropic", "claude-opus-5-5").output, 20);
});

// Lookup

test("lookup: the exact id, then the id without one snapshot date", () => {
  assert.equal(entry("openai", "gpt-4o-2024-08-06").model, "gpt-4o");
  assert.equal(entry("openai", "gpt-4o-mini-2024-07-18").model, "gpt-4o-mini");
  assert.equal(entry("anthropic", "claude-haiku-4-5-20251001").model, "claude-haiku-4-5");
  assert.equal(entry("anthropic", "claude-sonnet-4-5-20250929").model, "claude-sonnet-4-5");
  // One date only, and only at the end.
  assert.equal(index.find("openai", "gpt-4o-2024-08-06-2024-08-06"), null);
  assert.equal(index.find("openai", "gpt-4o-2024-08-06-preview"), null);
});

test("lookup: the retired Claude 4 and 4.1 models match by their dated id and by their API alias", () => {
  const spellings: Array<[model: string, key: string]> = [
    ["claude-opus-4-1-20250805", "claude-opus-4-1"],
    ["claude-opus-4-1", "claude-opus-4-1"],
    ["claude-opus-4-20250514", "claude-opus-4"],
    ["claude-opus-4-0", "claude-opus-4-0"],
    ["claude-sonnet-4-20250514", "claude-sonnet-4"],
    ["claude-sonnet-4-0", "claude-sonnet-4-0"],
  ];
  for (const [model, key] of spellings) {
    assert.equal(entry("anthropic", model).model, key, model);
  }
  // Every spelling gets the same prices. Opus: 700 × $15 + 200 read × $1.50 + 100 written × $30 + 100 out × $75.
  // Sonnet: 700 × $3 + 200 × $0.30 + 100 × $6 + 100 × $15.
  for (const model of ["claude-opus-4-1-20250805", "claude-opus-4-1", "claude-opus-4-20250514", "claude-opus-4-0"]) {
    assert.equal(computeCost(entry("anthropic", model), usage(1000, 100, 200, 100)), 0.0213, model);
  }
  for (const model of ["claude-sonnet-4-20250514", "claude-sonnet-4-0"]) {
    assert.equal(computeCost(entry("anthropic", model), usage(1000, 100, 200, 100)), 0.00426, model);
    // No prices above the 200K context window, whichever id the span has.
    assert.equal(computeCost(entry("anthropic", model), usage(200_000, 0)), 0.6, model);
    assert.equal(computeCost(entry("anthropic", model), usage(200_001, 0)), null, model);
  }
});

test("lookup: no prefix or fuzzy matching", () => {
  assert.equal(entry("openai", "gpt-4o").model, "gpt-4o");
  assert.equal(entry("openai", "gpt-4o-mini").model, "gpt-4o-mini");
  for (const model of ["gpt-4", "gpt-4o-mini-tts", "gpt-4o-audio-preview", "GPT-4O", "gpt-4o ", "ft:gpt-4o-2024-08-06:acme::x1"]) {
    assert.equal(index.find("openai", model), null, model);
  }
});

test("lookup: the provider must match when the span has one", () => {
  assert.equal(index.find("anthropic", "gpt-4o"), null);
  for (const provider of ["azure", "openrouter", "ollama", "aws"]) {
    assert.equal(index.find(provider, "gpt-4o"), null, provider);
  }
  // Without a provider the model id alone decides.
  assert.equal(entry(null, "claude-sonnet-4-6").provider, "anthropic");
});

test("lookup: a model id two providers share matches neither without a provider", () => {
  const shared = createPriceIndex([
    { provider: "openai", model: "shared", input: 1, output: 2 },
    { provider: "azure", model: "shared", input: 3, output: 4 },
  ]);
  assert.equal(shared.find(null, "shared"), null);
  assert.equal(shared.find("azure", "shared")?.input, 3);
});

test("providers are named like the table: lowercased, up to the first dot", () => {
  assert.equal(normalizeProvider("openai.chat"), "openai");
  assert.equal(normalizeProvider("OpenAI"), "openai");
  assert.equal(normalizeProvider("anthropic.messages"), "anthropic");
  assert.equal(normalizeProvider("azure.ai.openai"), "azure");
  assert.equal(normalizeProvider(""), null);
  assert.equal(normalizeProvider(null), null);
});

// The formula

test("cost: input and output at the entry's prices, per million tokens", () => {
  // 166 × $0.15 + 39 × $0.60, per million.
  assert.equal(computeCost(entry("openai", "gpt-4o-mini"), usage(166, 39)), 0.0000483);
  assert.equal(computeCost(entry("openai", "gpt-4o"), usage(1_000_000, 1_000_000)), 12.5);
  assert.equal(computeCost(entry("openai", "gpt-4o"), usage(0, 0)), 0);
});

test("cost: inputTokens includes the cache parts, which pay their own prices", () => {
  // Sonnet 4.6: 200 uncached × $3 + 600 read × $0.30 + 200 written × $6 + 100 out × $15.
  assert.equal(computeCost(entry("anthropic", "claude-sonnet-4-6"), usage(1000, 100, 600, 200)), 0.00348);
  // gpt-4o: 1000 in, 800 of them cached at $1.25, the rest at $2.50.
  assert.equal(computeCost(entry("openai", "gpt-4o"), usage(1000, 0, 800)), 0.0015);
});

test("cost: cache tokens the entry has no price for give no estimate; zero of them is fine", () => {
  // gpt-5.5-cyber-preview lists no cache-write price; gpt-5.5-pro no cached-input price.
  assert.equal(computeCost(entry("openai", "gpt-5.5-cyber-preview"), usage(1000, 10, 0, 100)), null);
  assert.equal(computeCost(entry("openai", "gpt-5.5-pro"), usage(1000, 10, 100)), null);
  // 1000 × $12.50 + 10 × $75.
  assert.equal(computeCost(entry("openai", "gpt-5.5-cyber-preview"), usage(1000, 10, 0, 0)), 0.01325);
});

test("cost: cache parts larger than the whole prompt break the contract, so no estimate", () => {
  assert.equal(computeCost(entry("anthropic", "claude-sonnet-4-6"), usage(100, 10, 80, 40)), null);
});

test("cost: rounded to eight decimals, as cost_usd stores it", () => {
  // One cached token at $0.075 per million is $0.000000075.
  assert.equal(computeCost(entry("openai", "gpt-4o-mini"), usage(1, 0, 1)), 0.00000008);
  assert.equal(computeCost(entry("openai", "gpt-6-luna"), usage(1, 0, 1)), 0.00000001);
});

test("cost: a result too large for cost_usd gives no estimate, never a failed ingest", () => {
  const expensive: PriceEntry = { provider: "acme", model: "big", input: 100_000, output: 0 };
  assert.equal(computeCost(expensive, usage(9_999_999, 0)), 999_999.9);
  assert.equal(computeCost(expensive, usage(10_000_000, 0)), null);
});

// Tiers

test("tiers: Claude Haiku 5.5 prompts over 100,000 tokens pay the higher prices, every field", () => {
  const haiku = entry("anthropic", "claude-haiku-5-5");
  assert.equal(computeCost(haiku, usage(100_000, 1000)), 0.0105);
  // 100,001 tokens: $0.50 in, $2.50 out.
  assert.equal(computeCost(haiku, usage(100_001, 1000)), 0.0525005);
  // Cache reads count toward the threshold and pay the long cache price.
  assert.equal(computeCost(haiku, usage(150_000, 0, 140_000, 10_000)), 0.017);
});

test("tiers: OpenAI long context over 272,000 prompt tokens", () => {
  // The page: "Short: ≤272K input tokens", "Long: >272K input tokens".
  const gpt54 = entry("openai", "gpt-5.4");
  assert.equal(computeCost(gpt54, usage(272_000, 0)), 0.68);
  assert.equal(computeCost(gpt54, usage(272_001, 0)), 1.360005);
  const astra = entry("openai", "gpt-6.3-astra");
  // Short: 72,000 × $8 + 100,000 read × $0.40 + 100,000 written × $20.
  assert.equal(computeCost(astra, usage(272_000, 0, 100_000, 100_000)), 2.616);
  // Long: 72,001 × $16 + 100,000 read × $0.80 + 100,000 written × $40.
  assert.equal(computeCost(astra, usage(272_001, 0, 100_000, 100_000)), 5.232016);
});

test("tiers: every OpenAI long-context tier starts over 272,000 tokens", () => {
  const openai = BUILT_IN_PRICES.models.filter((price) => price.provider === "openai" && price.longContext);
  assert.ok(openai.length > 0);
  for (const price of openai) {
    assert.equal(price.longContext?.fromInputTokens, 272_001, price.model);
  }
});

test("tiers: above a threshold the page has no prices for, no estimate", () => {
  assert.equal(computeCost(entry("openai", "gpt-5.6-cyber"), usage(272_000, 0)), 3.4);
  assert.equal(computeCost(entry("openai", "gpt-5.6-cyber"), usage(272_001, 0)), null);
  assert.equal(computeCost(entry("anthropic", "claude-sonnet-4-5"), usage(200_000, 0)), 0.6);
  assert.equal(computeCost(entry("anthropic", "claude-sonnet-4-5"), usage(200_001, 0)), null);
});

// Which spans get an estimate

test("an LLM span without a cost gets one; everything else is left alone", () => {
  assert.equal(estimateSpanCost(index, llmSpan()), 0.0000483);
  // The response model (dated) also matches.
  assert.equal(estimateSpanCost(index, llmSpan({ model: "gpt-4o-mini-2024-07-18" })), 0.0000483);
  // The Vercel AI SDK's provider form.
  assert.equal(estimateSpanCost(index, llmSpan({ provider: "openai.chat" })), 0.0000483);
  assert.equal(estimateSpanCost(index, llmSpan({ provider: null })), 0.0000483);

  assert.equal(estimateSpanCost(index, llmSpan({ kind: "tool" })), null);
  assert.equal(estimateSpanCost(index, llmSpan({ costUsd: 0.5, costSource: "reported" })), null);
  assert.equal(estimateSpanCost(index, llmSpan({ model: null })), null);
  assert.equal(estimateSpanCost(index, llmSpan({ inputTokens: null })), null);
  assert.equal(estimateSpanCost(index, llmSpan({ outputTokens: null })), null);
  assert.equal(estimateSpanCost(index, llmSpan({ model: "llama3.1:8b", provider: "ollama" })), null);
  assert.equal(estimateSpanCost(index, llmSpan({ provider: "azure.openai" })), null);
});

test("a replay's served and blocked spans made no call, so they get no cost; live calls do", () => {
  assert.equal(estimateSpanCost(index, llmSpan({}, { [REPLAY_MODE_ATTRIBUTE]: "cached" })), null);
  assert.equal(estimateSpanCost(index, llmSpan({}, { [REPLAY_MODE_ATTRIBUTE]: "blocked" })), null);
  assert.equal(estimateSpanCost(index, llmSpan({}, { [REPLAY_MODE_ATTRIBUTE]: "something-else" })), null);
  assert.equal(estimateSpanCost(index, llmSpan({}, { [REPLAY_MODE_ATTRIBUTE]: null })), null);
  assert.equal(estimateSpanCost(index, llmSpan({}, { [REPLAY_MODE_ATTRIBUTE]: "live" })), 0.0000483);
});

test("cache attributes: counts are priced, anything else gives no estimate", () => {
  const sonnet = { model: "claude-sonnet-4-6", provider: "anthropic", inputTokens: 1000, outputTokens: 100 };
  assert.equal(
    estimateSpanCost(index, llmSpan(sonnet, { [CACHE_READ_ATTRIBUTE]: 600, [CACHE_CREATION_ATTRIBUTE]: 200 })),
    0.00348,
  );
  assert.equal(estimateSpanCost(index, llmSpan(sonnet, { [CACHE_READ_ATTRIBUTE]: 0 })), 0.0045);
  for (const bad of ["600", -1, 1.5, null, [600]]) {
    assert.equal(estimateSpanCost(index, llmSpan(sonnet, { [CACHE_READ_ATTRIBUTE]: bad })), null, JSON.stringify(bad));
  }
});

test("the estimator marks what it fills in as estimated and returns other spans as they were", () => {
  const estimate = createCostEstimator(BUILT_IN_PRICES.models);
  const reported = llmSpan({ spanId: "00f067aa0ba902b8", costUsd: 0.25, costSource: "reported" });
  const tool = llmSpan({ spanId: "00f067aa0ba902b9", kind: "tool" });
  const [estimated, keptReported, keptTool] = estimate([llmSpan(), reported, tool]);
  assert.deepEqual([estimated?.costUsd, estimated?.costSource], [0.0000483, "estimated"]);
  assert.equal(keptReported, reported);
  assert.equal(keptTool, tool);
});

// Prices files

const validFile = {
  tableDate: "2027-01-05",
  models: [
    { provider: "openai", model: "gpt-4o", input: 2, output: 8 },
    { provider: "azure", model: "gpt-4o", input: 2.75, output: 11, cacheRead: 1.375, note: "our contract" },
  ],
};

test("a prices file is checked against the schema", () => {
  const table = parsePriceTable(validFile, "test file");
  assert.equal(table.tableDate, "2027-01-05");
  assert.deepEqual(table.models[1], { provider: "azure", model: "gpt-4o", input: 2.75, output: 11, cacheRead: 1.375, note: "our contract" });
});

test("a prices file with mistakes is refused with every problem named", () => {
  const broken = {
    tableDate: "2027-13-01",
    extra: true,
    models: [
      { provider: "OpenAI", model: "gpt-4o", input: 2, output: 8 },
      { provider: "openai", model: "gpt-4o", input: -1, cache_read: 1 },
      { provider: "azure.openai", model: " padded", input: 1, output: 1 },
      { provider: "acme", model: "x", input: 1, output: 1, longContext: { fromInputTokens: 0, input: 2 } },
      { provider: "acme", model: "y", input: 1, output: 1, verifiedOn: "yesterday" },
      { provider: "acme", model: "z", input: 1, output: 1 },
      { provider: "acme", model: "z", input: 2, output: 2 },
      "not an object",
    ],
  };
  assert.throws(
    () => parsePriceTable(broken, "AGENTTRACE_PRICES_FILE (prices.json)"),
    (error: unknown) => {
      assert.ok(error instanceof PriceTableError);
      const lines = error.message.split("\n");
      assert.equal(lines[0], "AGENTTRACE_PRICES_FILE (prices.json) is not a valid prices file:");
      for (const expected of [
        "tableDate must be a date, YYYY-MM-DD",
        "extra is not a known field",
        "models[0].provider must be a lowercase provider name",
        "models[1].cache_read is not a known field",
        "models[1].input must be a number of USD per million tokens",
        "models[1].output is required",
        "models[2].provider must be a lowercase provider name",
        "models[2].model must be a model id",
        "models[3].longContext.fromInputTokens must be a whole number",
        "models[3].longContext.output is required",
        "models[4].verifiedOn must be a date, YYYY-MM-DD",
        "models[6] repeats acme z from models[5]",
        "models[7] must be an object",
      ]) {
        assert.ok(lines.some((line) => line.startsWith(`  - ${expected}`)), `${expected}\n${error.message}`);
      }
      return true;
    },
  );
  assert.throws(() => parsePriceTable([], "x"), /must be a JSON object with "tableDate" and "models"/);
});

test("overrides replace the built-in entry for the same provider and model, and add new ones", () => {
  const merged = createPriceIndex(mergePriceTables(BUILT_IN_PRICES, parsePriceTable(validFile, "test file")));
  assert.equal(merged.find("openai", "gpt-4o")?.input, 2);
  assert.equal(merged.find("openai", "gpt-4o")?.cacheRead, undefined, "replaced whole, not field by field");
  assert.equal(merged.find("azure", "gpt-4o")?.input, 2.75);
  assert.equal(merged.find("openai", "gpt-4o-mini")?.input, 0.15, "the rest stay");
  // gpt-4o is now under two providers: a span without one matches neither.
  assert.equal(merged.find(null, "gpt-4o"), null);
});

// Configuration

test("AGENTTRACE_ESTIMATE_COSTS: on by default, off with false or 0, anything else stops the server", () => {
  for (const on of [undefined, "", " true ", "TRUE", "1"]) {
    assert.equal(parseEstimateCosts(on), true, String(on));
  }
  for (const off of ["false", "False", "0"]) {
    assert.equal(parseEstimateCosts(off), false, off);
  }
  for (const bad of ["no", "off", "yes", "2"]) {
    assert.throws(() => parseEstimateCosts(bad), /Invalid AGENTTRACE_ESTIMATE_COSTS value/, bad);
  }
});

test("loadPricing: built-in prices by default, a prices file laid over them, or off", () => {
  const builtIn = loadPricing({});
  assert.deepEqual(builtIn.info, { estimating: true, tableDate: BUILT_IN_PRICES.tableDate, overridesTableDate: null });
  assert.equal(builtIn.estimateCosts?.([llmSpan()])[0]?.costUsd, 0.0000483);
  assert.match(describePricing(builtIn), /^Estimating LLM costs from list prices dated \d{4}-\d{2}-\d{2}\. See docs\/COSTS\.md\.$/);

  const files: Record<string, string> = {};
  const readFile = (filePath: string): string => {
    const text = files[filePath];
    if (text === undefined) {
      throw new Error(`ENOENT: no such file or directory, open '${filePath}'`);
    }
    return text;
  };
  const filePath = "test-prices.json";
  const resolved = path.resolve(filePath);
  files[resolved] = JSON.stringify(validFile);

  const withFile = loadPricing({ AGENTTRACE_PRICES_FILE: filePath }, readFile);
  assert.equal(withFile.info.overridesTableDate, "2027-01-05");
  // 166 × $2 + 39 × $8, per million, instead of the list price.
  assert.equal(withFile.estimateCosts?.([llmSpan({ model: "gpt-4o" })])[0]?.costUsd, 0.000644);
  assert.equal(withFile.estimateCosts?.([llmSpan({ model: "gpt-4o", provider: "azure" })])[0]?.costUsd, 0.0008855);
  assert.match(describePricing(withFile), /with the prices in AGENTTRACE_PRICES_FILE \(dated 2027-01-05\)/);

  const off = loadPricing({ AGENTTRACE_ESTIMATE_COSTS: "false", AGENTTRACE_PRICES_FILE: filePath }, readFile);
  assert.equal(off.estimateCosts, null);
  assert.equal(off.info.estimating, false);
  assert.match(describePricing(off), /^Cost estimation is off/);

  // The file is checked even with estimation off, so turning it on cannot fail.
  files[resolved] = "{ not json";
  assert.throws(
    () => loadPricing({ AGENTTRACE_ESTIMATE_COSTS: "false", AGENTTRACE_PRICES_FILE: filePath }, readFile),
    new RegExp(`^Error: AGENTTRACE_PRICES_FILE: ${escape(resolved)} is not valid JSON`),
  );
  files[resolved] = JSON.stringify({ tableDate: "2027-01-05", models: [{ provider: "acme", model: "x", input: "1", output: 1 }] });
  assert.throws(() => loadPricing({ AGENTTRACE_PRICES_FILE: filePath }, readFile), /models\[0\]\.input must be a number/);
  assert.throws(
    () => loadPricing({ AGENTTRACE_PRICES_FILE: `${filePath}.missing` }, readFile),
    /^Error: AGENTTRACE_PRICES_FILE: cannot read .*prices\.json\.missing: ENOENT/,
  );
});

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Cache writes by lifetime

const [ANTHROPIC_SPLIT, OPENAI_SPLIT] = CACHE_WRITE_SPLITS as [{ short: string; long: string }, { short: string; long: string }];

test("split writes: each part pays its own price when they add up to the cache-write total", () => {
  const sonnet = entry("anthropic", "claude-sonnet-4-5");
  // Every write at the 1-hour price, today's rule: 600 × $3 + 400 × $6 + 100 × $15.
  assert.equal(computeCost(sonnet, usage(1000, 100, 0, 400)), 0.0057);
  // 300 at the 5-minute price, 100 at the 1-hour one: 600 × $3 + 300 × $3.75 + 100 × $6 + 100 × $15.
  assert.equal(computeCost(sonnet, { ...usage(1000, 100, 0, 400), cacheWriteShortTokens: 300 }), 0.005025);
  // All of them 5-minute writes: 600 × $3 + 400 × $3.75 + 100 × $15.
  assert.equal(computeCost(sonnet, { ...usage(1000, 100, 0, 400), cacheWriteShortTokens: 400 }), 0.0048);
  // gpt-6.3-astra's 30-minute ($10) and 12-hour ($20) writes: 600 × $8 + 300 × $10 + 100 × $20 + 100 × $40.
  const astra = entry("openai", "gpt-6.3-astra");
  assert.equal(computeCost(astra, usage(1000, 100, 0, 400)), 0.0168);
  assert.equal(computeCost(astra, { ...usage(1000, 100, 0, 400), cacheWriteShortTokens: 300 }), 0.0138);
  // Above Haiku 5.5's 100,000-token threshold the long-context write prices apply:
  // 100,000 × $0.50 + 50,000 × $0.625 + 50,000 × $1 + 1,000 × $2.50.
  const haiku = entry("anthropic", "claude-haiku-5-5");
  assert.equal(computeCost(haiku, { ...usage(200_000, 1000, 0, 100_000), cacheWriteShortTokens: 50_000 }), 0.13375);
});

test("split writes: without a short-lived price the longest-lived one pays for all of them", () => {
  // An override that lists only the longest-lived write.
  const onePrice: PriceEntry = { provider: "acme", model: "m", input: 3, output: 15, cacheWrite: 6 };
  assert.equal(computeCost(onePrice, { ...usage(1000, 100, 0, 400), cacheWriteShortTokens: 300 }), 0.0057);
  // Only short-lived writes and a price for them: priced, even though one
  // without the split would pay cacheWrite.
  const both: PriceEntry = { ...onePrice, cacheWriteShort: 3.75 };
  assert.equal(computeCost(both, { ...usage(1000, 100, 0, 400), cacheWriteShortTokens: 400 }), 0.0048);
  // No write price at all: no estimate, split or not.
  const none: PriceEntry = { provider: "acme", model: "n", input: 3, output: 15 };
  assert.equal(computeCost(none, { ...usage(1000, 100, 0, 400), cacheWriteShortTokens: 300 }), null);
  assert.equal(computeCost(none, { ...usage(1000, 100, 0, 0), cacheWriteShortTokens: 0 }), 0.0045);
});

test("split attributes: used only when both are counts that add up to the cache-write total", () => {
  const sonnet = { model: "claude-sonnet-4-5", provider: "anthropic", inputTokens: 1000, outputTokens: 100 };
  const writes = { [CACHE_CREATION_ATTRIBUTE]: 400 };
  const split = (short: unknown, long: unknown, names = ANTHROPIC_SPLIT): JsonObject => ({
    ...writes,
    ...(short === undefined ? {} : { [names.short]: short as number }),
    ...(long === undefined ? {} : { [names.long]: long as number }),
  });
  assert.equal(estimateSpanCost(index, llmSpan(sonnet, split(300, 100))), 0.005025);
  assert.equal(estimateSpanCost(index, llmSpan(sonnet, split(400, 0))), 0.0048);
  // Anything else: every write at the 1-hour price, as before.
  for (const [short, long] of [
    [300, 101], // more than the total
    [300, 99], // less
    [300, undefined], // one of the two
    [undefined, 100],
    ["300", 100], // not counts
    [300.5, 99.5],
    [-100, 500],
    [null, 400],
  ]) {
    assert.equal(estimateSpanCost(index, llmSpan(sonnet, split(short, long))), 0.0057, JSON.stringify([short, long]));
  }
  // Without the total, the parts have nothing to add up to: no writes at all.
  assert.equal(estimateSpanCost(index, llmSpan(sonnet, { [ANTHROPIC_SPLIT.short]: 0, [ANTHROPIC_SPLIT.long]: 0 })), 0.0045);
  // OpenAI's names on an OpenAI call: 600 × $8 + 300 × $10 + 100 × $20 + 100 × $40.
  const astra = { model: "gpt-6.3-astra", provider: "openai", inputTokens: 1000, outputTokens: 100 };
  assert.equal(estimateSpanCost(index, llmSpan(astra, split(300, 100, OPENAI_SPLIT))), 0.0138);
  // Both providers' pairs at once: which one counts is a guess, so neither does.
  assert.equal(
    estimateSpanCost(index, llmSpan(sonnet, { ...split(300, 100), ...split(100, 300, OPENAI_SPLIT) })),
    0.0057,
  );
});

// Service tiers and speed

test("the pricing tier: standard unless the span says otherwise; nothing a page has no price for", () => {
  const tierOf = (attributes: JsonObject) => pricingTier(llmSpan({}, attributes));
  assert.equal(tierOf({}), null);
  assert.equal(tierOf({ [SERVICE_TIER_ATTRIBUTE]: "default" }), null);
  assert.equal(tierOf({ [SERVICE_TIER_ATTRIBUTE]: "standard" }), null);
  assert.equal(tierOf({ [SPEED_ATTRIBUTE]: "standard" }), null);
  assert.equal(tierOf({ [SERVICE_TIER_ATTRIBUTE]: "standard", [SPEED_ATTRIBUTE]: "standard" }), null);
  assert.equal(tierOf({ [SERVICE_TIER_ATTRIBUTE]: "priority" }), "priority");
  assert.equal(tierOf({ [SERVICE_TIER_ATTRIBUTE]: "flex", [SPEED_ATTRIBUTE]: "standard" }), "flex");
  assert.equal(tierOf({ [SPEED_ATTRIBUTE]: "fast" }), "fast");
  assert.equal(tierOf({ [SERVICE_TIER_ATTRIBUTE]: "standard", [SPEED_ATTRIBUTE]: "fast" }), "fast");
  // Verbatim: "Priority" is not "priority", and it has no price.
  assert.equal(tierOf({ [SERVICE_TIER_ATTRIBUTE]: "Priority" }), "Priority");
  // No page prices a non-standard tier at fast speed; an unknown speed or a
  // tier or speed that is not text cannot be priced.
  assert.equal(tierOf({ [SERVICE_TIER_ATTRIBUTE]: "priority", [SPEED_ATTRIBUTE]: "fast" }), undefined);
  assert.equal(tierOf({ [SPEED_ATTRIBUTE]: "turbo" }), undefined);
  for (const bad of [null, 1, true, ["priority"], { tier: "priority" }]) {
    assert.equal(tierOf({ [SERVICE_TIER_ATTRIBUTE]: bad }), undefined, JSON.stringify(bad));
    assert.equal(tierOf({ [SPEED_ATTRIBUTE]: bad }), undefined, JSON.stringify(bad));
  }
});

test("tiers: a call on another tier pays that tier's prices, and never the standard ones", () => {
  const call = (model: string, provider: string, attributes: JsonObject, inputTokens = 1000) =>
    estimateSpanCost(index, llmSpan({ model, provider, inputTokens, outputTokens: 100 }, attributes));
  const tier = (value: string): JsonObject => ({ [SERVICE_TIER_ATTRIBUTE]: value });

  // Standard: 1000 × $8 + 100 × $40.
  assert.equal(call("gpt-6.3-astra", "openai", {}), 0.012);
  assert.equal(call("gpt-6.3-astra", "openai", tier("default")), 0.012);
  // Fast mode, reported as "priority" by GPT-5.6 and earlier: 1000 × $16 + 100 × $80.
  assert.equal(call("gpt-6.3-astra", "openai", tier("priority")), 0.024);
  assert.equal(call("gpt-6.3-astra", "openai", tier("fast")), 0.024);
  // Ultrafast: 1000 × $60 + 100 × $300.
  assert.equal(call("gpt-6-astra", "openai", tier("ultrafast")), 0.09);
  // Flex: 1000 × $0.375 + 100 × $2.25.
  assert.equal(call("gpt-5.4-mini", "openai", tier("flex")), 0.0006);
  // No price on the page: flex on a model without Flex, Ultrafast on one
  // without it, Fast on a model with no Fast row, Scale Tier, Batch, auto.
  assert.equal(call("gpt-6.3-astra", "openai", tier("flex")), null);
  assert.equal(call("gpt-6.3-astra", "openai", tier("ultrafast")), null);
  assert.equal(call("gpt-5.5-pro", "openai", tier("priority")), null);
  for (const value of ["scale", "batch", "auto", "turbo", "", "Priority"]) {
    assert.equal(call("gpt-6.3-astra", "openai", tier(value)), null, value);
  }

  // Anthropic fast mode on Opus 5.5: 1000 × $8 + 100 × $40.
  const fast: JsonObject = { [SPEED_ATTRIBUTE]: "fast" };
  assert.equal(call("claude-opus-5-5", "anthropic", fast), 0.012);
  assert.equal(call("claude-opus-5-5", "anthropic", { ...fast, [SERVICE_TIER_ATTRIBUTE]: "standard" }), 0.012);
  // With cache parts, at the page's multipliers on the fast input price:
  // 300 × $8 + 500 × $0.40 (0.05×) + 200 × $16 (1-hour, 2×) + 100 × $40.
  assert.equal(call("claude-opus-5-5", "anthropic", { ...fast, [CACHE_READ_ATTRIBUTE]: 500, [CACHE_CREATION_ATTRIBUTE]: 200 }), 0.0098);
  // ... and 5-minute writes at 1.25×: 300 × $8 + 500 × $0.40 + 200 × $10 + 100 × $40.
  assert.equal(
    call("claude-opus-5-5", "anthropic", {
      ...fast,
      [CACHE_READ_ATTRIBUTE]: 500,
      [CACHE_CREATION_ATTRIBUTE]: 200,
      [ANTHROPIC_SPLIT.short]: 200,
      [ANTHROPIC_SPLIT.long]: 0,
    }),
    0.0086,
  );
  // Fast mode applies across the full context window: 500,000 × $8.
  assert.equal(call("claude-opus-5-5", "anthropic", fast, 500_000), 4.004);
  // No fast mode for the model, no Priority Tier price, no batch tier, and
  // no page for a non-standard tier at fast speed.
  assert.equal(call("claude-sonnet-4-6", "anthropic", fast), null);
  assert.equal(call("claude-opus-5-5", "anthropic", tier("priority")), null);
  assert.equal(call("claude-opus-5-5", "anthropic", tier("batch")), null);
  assert.equal(call("claude-opus-5-5", "anthropic", { ...fast, [SERVICE_TIER_ATTRIBUTE]: "priority" }), null);
});

test("tiers: long context on a tier pays the tier's long-context prices; a '-' on the page is no estimate", () => {
  const call = (model: string, value: string, inputTokens: number) =>
    estimateSpanCost(index, llmSpan({ model, provider: "openai", inputTokens, outputTokens: 100 }, { [SERVICE_TIER_ATTRIBUTE]: value }));
  // gpt-6.3-astra on Fast: 272,000 × $16 + 100 × $80; over it, 272,001 × $32 + 100 × $120.
  assert.equal(call("gpt-6.3-astra", "priority", 272_000), 4.36);
  assert.equal(call("gpt-6.3-astra", "priority", 272_001), 8.716032);
  // Flex over 272K: 272,001 × $5 + 100 × $22.50.
  assert.equal(call("gpt-5.5", "flex", 272_001), 1.362255);
  // The Fast table's long-context cells for gpt-5.5 are "-".
  assert.equal(call("gpt-5.5", "priority", 272_000), 3.4075);
  assert.equal(call("gpt-5.5", "priority", 272_001), null);

  // A tier with no long-context prices of its own on an entry that has a
  // threshold: no price above it. A tier can have its own threshold too.
  const custom: PriceEntry = {
    provider: "acme",
    model: "m",
    input: 1,
    output: 1,
    longContext: { fromInputTokens: 1000, input: 2, output: 2 },
    tiers: {
      quick: { input: 3, output: 3 },
      slow: { input: 0.5, output: 0.5, longContext: { fromInputTokens: 500, input: 0.25, output: 0.25 } },
    },
  };
  assert.equal(computeCost(custom, usage(999, 0), "quick"), 0.002997);
  assert.equal(computeCost(custom, usage(1000, 0), "quick"), null);
  assert.equal(computeCost(custom, usage(499, 0), "slow"), 0.0002495);
  assert.equal(computeCost(custom, usage(1000, 0), "slow"), 0.00025);
  // An Object.prototype member is not a tier.
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.equal(computeCost(custom, usage(10, 0), name), null, name);
  }
});

test("OpenAI models before GPT-5.6: a cache write pays the input price of the tier the call ran on", () => {
  const call = (attributes: JsonObject, inputTokens = 1000, model = "gpt-5.4") =>
    estimateSpanCost(
      index,
      llmSpan(
        { model, provider: "openai", inputTokens, outputTokens: 100 },
        { [CACHE_READ_ATTRIBUTE]: 200, [CACHE_CREATION_ATTRIBUTE]: 300, ...attributes },
      ),
    );
  // 500 × $2.50 + 200 × $0.25 + 300 × $2.50 + 100 × $15.
  assert.equal(call({}), 0.00355);
  // Fast: 500 × $5 + 200 × $0.50 + 300 × $5 + 100 × $30.
  assert.equal(call({ [SERVICE_TIER_ATTRIBUTE]: "priority" }), 0.0071);
  // Flex: 500 × $1.25 + 200 × $0.13 + 300 × $1.25 + 100 × $7.50.
  assert.equal(call({ [SERVICE_TIER_ATTRIBUTE]: "flex" }), 0.001776);
  // Over 272K: 299,500 × $5 + 200 × $0.50 + 300 × $5 + 100 × $22.50.
  assert.equal(call({}, 300_000), 1.50135);
  // A 30m/12h split changes nothing: there is no shorter-lived price.
  assert.equal(
    call({ [OPENAI_SPLIT.short]: 100, [OPENAI_SPLIT.long]: 200 }),
    0.00355,
  );
  // gpt-4o: 500 × $2.50 + 200 × $1.25 + 300 × $2.50 + 100 × $10; on Fast, at $4.25, $2.125 and $17.
  assert.equal(call({}, 1000, "gpt-4o"), 0.00325);
  assert.equal(call({ [SERVICE_TIER_ATTRIBUTE]: "priority" }, 1000, "gpt-4o"), 0.005525);
  // The guide does not say whether these specialized models count as earlier ones.
  for (const model of ["gpt-5.5-cyber-preview", "gpt-rosalind-research", "gpt-rosalind-discovery"]) {
    assert.equal(call({}, 1000, model), null, model);
  }

  const atInput = (prices: { input?: number; cacheWrite?: number; cacheWriteShort?: number }, where: string) => {
    if (prices.input === undefined) return; // a "-" long-context cell
    assert.equal(prices.cacheWrite, prices.input, where);
    assert.equal(prices.cacheWriteShort, undefined, where);
  };
  const openai = BUILT_IN_PRICES.models.filter((item) => item.provider === "openai");
  for (const item of openai.filter((candidate) => candidate.cacheWriteShort === undefined && candidate.cacheWrite !== undefined)) {
    atInput(item, item.model);
    if (item.longContext !== undefined) atInput(item.longContext, `${item.model} long context`);
    for (const [name, tier] of Object.entries(item.tiers ?? {})) {
      atInput(tier, `${item.model} ${name}`);
      if (tier.longContext !== undefined) atInput(tier.longContext, `${item.model} ${name} long context`);
    }
    assert.match(item.note ?? "", /no additional cache-write charge/, item.model);
  }
  assert.deepEqual(
    openai.filter((item) => item.cacheWrite === undefined).map((item) => item.model).sort(),
    ["gpt-5.5-cyber-preview", "gpt-rosalind-discovery", "gpt-rosalind-research"],
  );
});

test("the built-in tiers: from the pages, Fast and Priority alike, no tier a page has no per-token price for", () => {
  const allowed: Record<string, string[]> = { openai: ["priority", "fast", "ultrafast", "flex"], anthropic: ["fast"] };
  for (const item of BUILT_IN_PRICES.models) {
    if (item.cacheWriteShort !== undefined) {
      assert.ok(item.cacheWrite !== undefined && item.cacheWriteShort < item.cacheWrite, `${item.model} short write`);
    }
    if (item.tiers === undefined) continue;
    for (const [name, prices] of Object.entries(item.tiers)) {
      assert.ok(allowed[item.provider]?.includes(name), `${item.provider} ${item.model} ${name}`);
      // A tier of a model with long-context prices says what it does above the threshold.
      assert.equal(prices.longContext?.fromInputTokens, item.longContext?.fromInputTokens, `${item.model} ${name}`);
    }
    if (item.tiers.fast !== undefined && item.provider === "openai") {
      assert.deepEqual(item.tiers.priority, item.tiers.fast, item.model);
    }
  }
  // Anthropic's fast mode: the page's input and output prices, its cache prices
  // from the page's multipliers on the fast input price.
  const fastMode: Record<string, [number, number, number]> = {
    "claude-fable-5-2": [16, 80, 0.025],
    "claude-mythos-5-2": [16, 80, 0.025],
    "claude-opus-5-5": [8, 40, 0.05],
    "claude-opus-5": [10, 50, 0.1],
  };
  const withFast = BUILT_IN_PRICES.models.filter((item) => item.provider === "anthropic" && item.tiers?.fast !== undefined);
  assert.deepEqual(withFast.map((item) => item.model).sort(), Object.keys(fastMode).sort());
  for (const [model, [input, output, hit]] of Object.entries(fastMode)) {
    assert.deepEqual(entry("anthropic", model).tiers?.fast, {
      input,
      output,
      cacheRead: Math.round(input * hit * 1e6) / 1e6,
      cacheWrite: input * 2,
      cacheWriteShort: input * 1.25,
    });
  }
  // The pages' Flex exclusions.
  for (const model of ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol"]) {
    assert.equal(entry("openai", model).tiers?.flex, undefined, model);
  }
});

// Prices files: cacheWriteShort and tiers

test("a prices file can set short-lived write prices and tiers, checked like the rest", () => {
  const table = parsePriceTable(
    {
      tableDate: "2027-01-05",
      models: [
        {
          provider: "acme",
          model: "m",
          input: 1,
          output: 2,
          cacheWrite: 2,
          cacheWriteShort: 1.25,
          longContext: { fromInputTokens: 1000, input: 2, output: 4, cacheWrite: 4, cacheWriteShort: 2.5 },
          tiers: {
            priority: { input: 2, output: 4, longContext: { fromInputTokens: 1000 } },
            flex_v2: { input: 0.5, output: 1, cacheRead: 0.05, cacheWrite: 1, cacheWriteShort: 0.625 },
          },
        },
      ],
    },
    "test file",
  );
  assert.deepEqual(table.models[0]?.tiers?.priority, { input: 2, output: 4, longContext: { fromInputTokens: 1000 } });
  assert.equal(table.models[0]?.longContext?.cacheWriteShort, 2.5);

  const broken = {
    tableDate: "2027-01-05",
    models: [
      { provider: "acme", model: "a", input: 1, output: 1, cacheWriteShort: 1 },
      { provider: "acme", model: "b", input: 1, output: 1, cacheWrite: 2, cacheWriteShort: "1" },
      { provider: "acme", model: "c", input: 1, output: 1, longContext: { fromInputTokens: 10, cacheWriteShort: 1 } },
      { provider: "acme", model: "d", input: 1, output: 1, tiers: [] },
      {
        provider: "acme",
        model: "e",
        input: 1,
        output: 1,
        tiers: {
          default: { input: 1, output: 1 },
          Priority: { input: 1, output: 1 },
          flex: { input: 1 },
          fast: { input: 1, output: 1, speed: "fast" },
          slow: "cheap",
          scale: { input: 1, output: 1, longContext: { fromInputTokens: 0 } },
          batch: { input: 1, output: 1, cacheWriteShort: 0.5 },
        },
      },
    ],
  };
  assert.throws(
    () => parsePriceTable(broken, "AGENTTRACE_PRICES_FILE (prices.json)"),
    (error: unknown) => {
      assert.ok(error instanceof PriceTableError);
      const lines = error.message.split("\n");
      for (const expected of [
        "models[0].cacheWriteShort needs cacheWrite",
        "models[1].cacheWriteShort must be a number of USD per million tokens",
        "models[2].longContext.cacheWriteShort needs cacheWrite",
        "models[2].longContext has cache prices but no input and output prices",
        "models[3].tiers must be an object of tiers",
        "models[4].tiers.default is the entry's own prices",
        "models[4].tiers.Priority is not a tier name",
        "models[4].tiers.flex.output is required",
        "models[4].tiers.fast.speed is not a known field",
        "models[4].tiers.slow must be an object of prices",
        "models[4].tiers.scale.longContext.fromInputTokens must be a whole number",
        "models[4].tiers.batch.cacheWriteShort needs cacheWrite",
      ]) {
        assert.ok(lines.some((line) => line.startsWith(`  - ${expected}`)), `${expected}\n${error.message}`);
      }
      return true;
    },
  );
});

// Why there is no estimate

/** llmSpan()'s gpt-4o-mini call: 166 × $0.15 + 39 × $0.60 per million tokens. */
const MINI_COST = 0.0000483;

test("costNote: every way an LLM span with token counts gets no estimate has its reason", () => {
  const why = (overrides: Partial<IngestSpan>, attributes: JsonObject = {}) =>
    explainSpanCost(index, llmSpan(overrides, attributes));
  const note = (costNote: CostNote) => ({ costUsd: null, costNote });
  const opus = { model: "claude-opus-5-5", provider: "anthropic" };

  assert.deepEqual(why({ model: null }), note("no_model"));
  assert.deepEqual(why({ outputTokens: null }), note("no_token_count"));
  assert.deepEqual(why({ inputTokens: null }), note("no_token_count"));
  assert.deepEqual(why({}, { [CACHE_READ_ATTRIBUTE]: "10" }), note("cache_count_invalid"));
  assert.deepEqual(why({}, { [CACHE_CREATION_ATTRIBUTE]: -1 }), note("cache_count_invalid"));
  assert.deepEqual(why({}, { [CACHE_READ_ATTRIBUTE]: 100, [CACHE_CREATION_ATTRIBUTE]: 100 }), note("cache_exceeds_input"));
  assert.deepEqual(why({ model: "gpt-9" }), note("unknown_model"));
  assert.deepEqual(why({ provider: "azure" }), note("unknown_model"));
  for (const bad of [1, null, ["priority"]]) {
    assert.deepEqual(why({}, { [SERVICE_TIER_ATTRIBUTE]: bad }), note("tier_invalid"), JSON.stringify(bad));
    assert.deepEqual(why({}, { [SPEED_ATTRIBUTE]: bad }), note("tier_invalid"), JSON.stringify(bad));
  }
  for (const value of ["priority", "flex", "scale", "turbo", "Priority", "constructor"]) {
    assert.deepEqual(why(opus, { [SERVICE_TIER_ATTRIBUTE]: value }), note("tier_unpriced"), value);
  }
  assert.deepEqual(why({ model: "claude-sonnet-4-6", provider: "anthropic" }, { [SPEED_ATTRIBUTE]: "fast" }), note("tier_unpriced"));
  assert.deepEqual(why({}, { [SPEED_ATTRIBUTE]: "turbo" }), note("tier_unpriced"));
  assert.deepEqual(why(opus, { [SERVICE_TIER_ATTRIBUTE]: "priority", [SPEED_ATTRIBUTE]: "fast" }), note("tier_unpriced"));
  assert.deepEqual(why({ model: "claude-sonnet-4-5", provider: "anthropic", inputTokens: 200_001 }), note("long_context_unpriced"));
  assert.deepEqual(
    why({ model: "gpt-5.5", inputTokens: 300_000 }, { [SERVICE_TIER_ATTRIBUTE]: "priority" }),
    note("long_context_unpriced"),
  );
  assert.deepEqual(why({ model: "gpt-5.5-pro" }, { [CACHE_READ_ATTRIBUTE]: 10 }), note("cache_read_unpriced"));
  assert.deepEqual(why({ model: "gpt-5.5-cyber-preview" }, { [CACHE_CREATION_ATTRIBUTE]: 10 }), note("cache_write_unpriced"));

  const expensive: PriceEntry = { provider: "acme", model: "big", input: 100_000, output: 0 };
  const big = createPriceIndex([expensive]);
  assert.deepEqual(
    explainSpanCost(big, llmSpan({ model: "big", provider: "acme", inputTokens: 10_000_000, outputTokens: 0 })),
    note("too_large"),
  );
  // Every code the type lists is reachable from the cases above.
  assert.deepEqual([...COST_NOTES].sort(), [
    "cache_count_invalid",
    "cache_exceeds_input",
    "cache_read_unpriced",
    "cache_write_unpriced",
    "long_context_unpriced",
    "no_model",
    "no_token_count",
    "tier_invalid",
    "tier_unpriced",
    "too_large",
    "unknown_model",
  ]);
});

test("costNote: a span that fails several ways gets the first reason, the span's own before the table's", () => {
  const why = (overrides: Partial<IngestSpan>, attributes: JsonObject = {}) =>
    explainSpanCost(index, llmSpan(overrides, attributes)).costNote;
  // An unknown model on a tier no one prices: the model.
  assert.equal(why({ model: "gpt-9" }, { [SERVICE_TIER_ATTRIBUTE]: "priority" }), "unknown_model");
  // A malformed cache count on an unknown model: the count.
  assert.equal(why({ model: "gpt-9" }, { [CACHE_READ_ATTRIBUTE]: 1.5 }), "cache_count_invalid");
  // Cache parts over the input on an unknown model: the contract.
  assert.equal(why({ model: "gpt-9" }, { [CACHE_READ_ATTRIBUTE]: 200 }), "cache_exceeds_input");
  // A tier the table has no price for, on a prompt too long for any price: the tier.
  assert.equal(why({ model: "gpt-5.5", inputTokens: 300_000 }, { [SERVICE_TIER_ATTRIBUTE]: "scale" }), "tier_unpriced");
  // No model and no output count: the model.
  assert.equal(why({ model: null, outputTokens: null }), "no_model");
});

test("costNote: none where nothing needed explaining, or the estimator does not apply", () => {
  const why = (overrides: Partial<IngestSpan>, attributes: JsonObject = {}) =>
    explainSpanCost(index, llmSpan(overrides, attributes));
  const none = { costUsd: null, costNote: null };
  assert.deepEqual(why({}), { costUsd: MINI_COST, costNote: null });
  assert.deepEqual(why({ kind: "tool", model: "gpt-9" }), none);
  assert.deepEqual(why({ model: "gpt-9", costUsd: 0.5 }), none);
  assert.deepEqual(why({ model: "gpt-9", inputTokens: null, outputTokens: null }), none);
  for (const mode of ["cached", "blocked"]) {
    assert.deepEqual(why({ model: "gpt-9" }, { [REPLAY_MODE_ATTRIBUTE]: mode }), none, mode);
  }
  // A live replay step is a call like any other.
  assert.deepEqual(why({ model: "gpt-9" }, { [REPLAY_MODE_ATTRIBUTE]: "live" }), { costUsd: null, costNote: "unknown_model" });
});

test("the estimator stores the note next to a missing estimate, and never next to a cost", () => {
  const estimate = createCostEstimator(BUILT_IN_PRICES.models);
  const [priced, unknown, reported, tool] = estimate([
    llmSpan(),
    llmSpan({ model: "gpt-9" }),
    llmSpan({ model: "gpt-9", costUsd: 0.5, costSource: "reported" }),
    llmSpan({ kind: "tool", model: "gpt-9" }),
  ]);
  assert.deepEqual([priced?.costUsd, priced?.costSource, priced?.costNote], [MINI_COST, "estimated", null]);
  assert.deepEqual([unknown?.costUsd, unknown?.costSource, unknown?.costNote], [null, null, "unknown_model"]);
  assert.deepEqual([reported?.costUsd, reported?.costSource, reported?.costNote], [0.5, "reported", null]);
  assert.deepEqual([tool?.costUsd, tool?.costNote], [null, null]);
});
