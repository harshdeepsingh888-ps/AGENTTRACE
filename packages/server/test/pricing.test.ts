import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import {
  CACHE_CREATION_ATTRIBUTE,
  CACHE_READ_ATTRIBUTE,
  REPLAY_MODE_ATTRIBUTE,
  computeCost,
  createCostEstimator,
  createPriceIndex,
  estimateSpanCost,
  normalizeProvider,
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
import type { IngestSpan } from "../src/modules/tracing/types";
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
    [{ input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: undefined }],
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
  // gpt-4o lists no cache-write price; gpt-5.5-pro no cached-input price.
  assert.equal(computeCost(entry("openai", "gpt-4o"), usage(1000, 10, 0, 100)), null);
  assert.equal(computeCost(entry("openai", "gpt-5.5-pro"), usage(1000, 10, 100)), null);
  assert.equal(computeCost(entry("openai", "gpt-4o"), usage(1000, 10, 0, 0)), 0.0026);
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
