import type { IngestSpan } from "../tracing/types";
import { priceKey, type PriceEntry, type TierPrices, type TokenPrices } from "./price-table";

/** OpenTelemetry GenAI semantic-convention names; the SDKs and OTLP exporters use them. */
export const CACHE_READ_ATTRIBUTE = "gen_ai.usage.cache_read.input_tokens";
export const CACHE_CREATION_ATTRIBUTE = "gen_ai.usage.cache_creation.input_tokens";
/** Set by the SDK's replay: "cached" and "blocked" spans made no call. */
export const REPLAY_MODE_ATTRIBUTE = "agenttrace.replay.mode";
/** The tier the provider served the call on, as it reports it ("default", "flex", "priority", ...). */
export const SERVICE_TIER_ATTRIBUTE = "agenttrace.llm.service_tier";
/** Anthropic's speed: "standard" or "fast". */
export const SPEED_ATTRIBUTE = "agenttrace.llm.speed";

/**
 * The cache writes split by lifetime, as each provider reports them: the
 * shorter-lived part first. Anthropic's own spans use the same names.
 */
export const CACHE_WRITE_SPLITS: readonly { short: string; long: string }[] = [
  {
    short: "anthropic.usage.cache_creation.ephemeral_5m_input_tokens",
    long: "anthropic.usage.cache_creation.ephemeral_1h_input_tokens",
  },
  {
    short: "openai.usage.cache_creation.ttl_30m_input_tokens",
    long: "openai.usage.cache_creation.ttl_12h_input_tokens",
  },
];

/** Service-tier values that mean the provider's standard prices. */
const STANDARD_TIERS = new Set(["default", "standard"]);
/** The tiers key for agenttrace.llm.speed "fast". */
const FAST_TIER = "fast";

/** One trailing snapshot date: -2024-08-06 or -20250929. */
const DATE_SUFFIX = /-(?:\d{4}-\d{2}-\d{2}|\d{8})$/;
/** cost_usd is NUMERIC(14, 8): it holds less than a million dollars. */
const COST_LIMIT = 1_000_000;

export interface TokenUsage {
  /** Every prompt token, the cache parts included. */
  inputTokens: number;
  outputTokens: number;
  /** The part of inputTokens read from the cache. */
  cacheReadTokens: number;
  /** The part of inputTokens written to the cache. */
  cacheWriteTokens: number;
  /**
   * The part of cacheWriteTokens written to the shorter-lived cache, when
   * the span splits its writes by lifetime and the parts add up to
   * cacheWriteTokens; the rest went to the longest-lived one.
   */
  cacheWriteShortTokens?: number;
}

/**
 * The span's provider as the price table names it: lowercased, up to the
 * first "." (the Vercel AI SDK reports "openai.chat"). Null when unset.
 */
export function normalizeProvider(provider: string | null): string | null {
  if (provider === null) {
    return null;
  }
  const name = provider.trim().toLowerCase().split(".")[0] ?? "";
  return name === "" ? null : name;
}

export interface PriceIndex {
  /**
   * The entry for `model`: its exact id first, then the id without one
   * trailing snapshot date. With a provider, only that provider's entries
   * count; without one, a model id two providers share matches neither.
   * No prefix or fuzzy matching: gpt-4o never matches gpt-4o-mini.
   */
  find(provider: string | null, model: string): PriceEntry | null;
}

export function createPriceIndex(entries: readonly PriceEntry[]): PriceIndex {
  const byKey = new Map<string, PriceEntry>();
  const byModel = new Map<string, PriceEntry[]>();
  for (const entry of entries) {
    byKey.set(priceKey(entry.provider, entry.model), entry);
    byModel.set(entry.model, [...(byModel.get(entry.model) ?? []), entry]);
  }

  const matches = (provider: string | null, model: string): PriceEntry[] => {
    if (provider === null) {
      return byModel.get(model) ?? [];
    }
    const entry = byKey.get(priceKey(provider, model));
    return entry === undefined ? [] : [entry];
  };

  return {
    find(provider, model) {
      const ids = [model];
      const undated = model.replace(DATE_SUFFIX, "");
      if (undated !== model && undated !== "") {
        ids.push(undated);
      }
      for (const id of ids) {
        const found = matches(provider, id);
        if (found.length > 0) {
          return found.length === 1 ? (found[0] as PriceEntry) : null;
        }
      }
      return null;
    },
  };
}

/**
 * The prices of `tier` (null: the entry's own), or null when the table has
 * none for it. Object.hasOwn, so a tier named like an Object.prototype
 * member is just an unknown tier.
 */
function tierPrices(entry: PriceEntry, tier: string | null): TierPrices | null {
  if (tier === null) {
    return entry;
  }
  const tiers = entry.tiers;
  return tiers !== undefined && Object.hasOwn(tiers, tier) ? (tiers[tier] as TierPrices) : null;
}

/**
 * The prices a prompt of `inputTokens` pays on `tier`: the tier's own
 * long-context prices above its threshold. A tier without long-context
 * prices of its own has none above the entry's threshold: the page does
 * not say what they are. Null when the table has no price.
 */
function pricesFor(entry: PriceEntry, tier: string | null, inputTokens: number): TokenPrices | null {
  const base = tierPrices(entry, tier);
  if (base === null) {
    return null;
  }
  const long = base.longContext;
  if (long === undefined) {
    const entryLong = entry.longContext;
    return entryLong !== undefined && inputTokens >= entryLong.fromInputTokens ? null : base;
  }
  if (inputTokens < long.fromInputTokens) {
    return base;
  }
  if (long.input === undefined || long.output === undefined) {
    return null;
  }
  const prices: TokenPrices = { input: long.input, output: long.output };
  if (long.cacheRead !== undefined) prices.cacheRead = long.cacheRead;
  if (long.cacheWrite !== undefined) prices.cacheWrite = long.cacheWrite;
  if (long.cacheWriteShort !== undefined) prices.cacheWriteShort = long.cacheWriteShort;
  return prices;
}

/**
 * Cache writes × USD per million tokens, or null without a price. Writes
 * split by lifetime pay each part's own price when the entry has both;
 * otherwise every write pays cacheWrite, the longest-lived write's price,
 * so an estimate errs high rather than low.
 */
function cacheWriteCost(prices: TokenPrices, writes: number, shortWrites: number | undefined): number | null {
  if (shortWrites !== undefined && shortWrites >= 0 && shortWrites <= writes) {
    const longWrites = writes - shortWrites;
    const shortPrice = shortWrites > 0 ? prices.cacheWriteShort : 0;
    const longPrice = longWrites > 0 ? prices.cacheWrite : 0;
    if (shortPrice !== undefined && longPrice !== undefined) {
      return shortWrites * shortPrice + longWrites * longPrice;
    }
  }
  if (writes === 0) {
    return 0;
  }
  return prices.cacheWrite === undefined ? null : writes * prices.cacheWrite;
}

/**
 * What `usage` costs at `entry`'s prices on `tier` (null: standard), in
 * USD, or null when the table cannot say without guessing:
 *
 *   (input − cache read − cache write) × input price
 *   + cache read × cache read price + cache write × cache write price
 *   + output × output price, all per million tokens,
 *
 * where writes split by lifetime pay each part's own price (see
 * cacheWriteCost). Null when the table has no prices for the tier, when
 * cache tokens were used that the entry has no price for, when the cache
 * parts add up to more than the whole prompt (the usage breaks the
 * "inputTokens includes the cache parts" contract), when the prompt is
 * long enough for a long-context tier the table has no prices for, and
 * when the result would not fit cost_usd.
 */
export function computeCost(entry: PriceEntry, usage: TokenUsage, tier: string | null = null): number | null {
  const prices = pricesFor(entry, tier, usage.inputTokens);
  if (prices === null) {
    return null;
  }
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = usage;
  if (cacheReadTokens > 0 && prices.cacheRead === undefined) {
    return null;
  }
  const writeCost = cacheWriteCost(prices, cacheWriteTokens, usage.cacheWriteShortTokens);
  if (writeCost === null) {
    return null;
  }
  const uncached = inputTokens - cacheReadTokens - cacheWriteTokens;
  if (uncached < 0) {
    return null;
  }

  // Tokens × USD per million tokens; × 100 gives units of $0.00000001,
  // the eight decimals of cost_usd, to round to.
  const perMillion =
    uncached * prices.input + cacheReadTokens * (prices.cacheRead ?? 0) + writeCost + outputTokens * prices.output;
  const cost = Math.round(perMillion * 100) / 1e8;
  return Number.isFinite(cost) && cost < COST_LIMIT ? cost : null;
}

/** A token-count attribute: 0 when absent, null when present but not a count. */
function tokenAttribute(span: IngestSpan, key: string): number | null {
  if (!Object.prototype.hasOwnProperty.call(span.attributes, key)) {
    return 0;
  }
  const value = span.attributes[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * The tiers key the span's call is priced at: null for the provider's
 * standard prices (no tier, or "default"/"standard", at no speed or
 * "standard"), the tier itself for another one, "fast" for Anthropic's
 * fast speed. Undefined when it cannot be priced: a tier or speed that is
 * not text, an unknown speed, or a non-standard tier at a non-standard
 * speed, which no price page covers.
 */
export function pricingTier(span: IngestSpan): string | null | undefined {
  const attributes = span.attributes;
  let tier: string | null = null;
  if (Object.prototype.hasOwnProperty.call(attributes, SERVICE_TIER_ATTRIBUTE)) {
    const value = attributes[SERVICE_TIER_ATTRIBUTE];
    if (typeof value !== "string") {
      return undefined;
    }
    tier = STANDARD_TIERS.has(value) ? null : value;
  }
  if (Object.prototype.hasOwnProperty.call(attributes, SPEED_ATTRIBUTE)) {
    const speed = attributes[SPEED_ATTRIBUTE];
    if (speed === FAST_TIER) {
      return tier === null ? FAST_TIER : undefined;
    }
    if (speed !== "standard") {
      return undefined;
    }
  }
  return tier;
}

/**
 * The shorter-lived part of `writes`, when exactly one provider's pair of
 * split attributes is on the span, both are counts and they add up to
 * `writes`. Otherwise undefined, and every write pays the longest-lived
 * price.
 */
function shortCacheWrites(span: IngestSpan, writes: number): number | undefined {
  const exact: number[] = [];
  for (const split of CACHE_WRITE_SPLITS) {
    const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(span.attributes, key);
    if (!has(split.short) || !has(split.long)) {
      continue;
    }
    const short = tokenAttribute(span, split.short);
    const long = tokenAttribute(span, split.long);
    if (short !== null && long !== null && short + long === writes) {
      exact.push(short);
    }
  }
  return exact.length === 1 ? exact[0] : undefined;
}

/**
 * The estimated cost of an LLM span that reports none, or null. Only for
 * a call that was made: a replay's "cached" span was served from the
 * recording and a "blocked" one never ran, so neither costs anything.
 */
export function estimateSpanCost(index: PriceIndex, span: IngestSpan): number | null {
  if (span.kind !== "llm" || span.costUsd !== null) {
    return null;
  }
  if (span.model === null || span.inputTokens === null || span.outputTokens === null) {
    return null;
  }
  if (
    Object.prototype.hasOwnProperty.call(span.attributes, REPLAY_MODE_ATTRIBUTE) &&
    span.attributes[REPLAY_MODE_ATTRIBUTE] !== "live"
  ) {
    return null;
  }
  const tier = pricingTier(span);
  if (tier === undefined) {
    return null;
  }
  const cacheReadTokens = tokenAttribute(span, CACHE_READ_ATTRIBUTE);
  const cacheWriteTokens = tokenAttribute(span, CACHE_CREATION_ATTRIBUTE);
  if (cacheReadTokens === null || cacheWriteTokens === null) {
    return null;
  }
  const entry = index.find(normalizeProvider(span.provider), span.model);
  if (entry === null) {
    return null;
  }
  const usage: TokenUsage = {
    inputTokens: span.inputTokens,
    outputTokens: span.outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
  };
  const shortWrites = shortCacheWrites(span, cacheWriteTokens);
  if (shortWrites !== undefined) {
    usage.cacheWriteShortTokens = shortWrites;
  }
  return computeCost(entry, usage, tier);
}

export type CostEstimator = (spans: readonly IngestSpan[]) => IngestSpan[];

/** Fills in costUsd, marked "estimated", wherever estimateSpanCost has one. */
export function createCostEstimator(entries: readonly PriceEntry[]): CostEstimator {
  const index = createPriceIndex(entries);
  return (spans) =>
    spans.map((span) => {
      const costUsd = estimateSpanCost(index, span);
      return costUsd === null ? span : { ...span, costUsd, costSource: "estimated" };
    });
}
