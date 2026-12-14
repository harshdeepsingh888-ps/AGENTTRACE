import type { IngestSpan } from "../tracing/types";
import { priceKey, type PriceEntry, type TokenPrices } from "./price-table";

/** OpenTelemetry GenAI semantic-convention names; the SDKs and OTLP exporters use them. */
export const CACHE_READ_ATTRIBUTE = "gen_ai.usage.cache_read.input_tokens";
export const CACHE_CREATION_ATTRIBUTE = "gen_ai.usage.cache_creation.input_tokens";
/** Set by the SDK's replay: "cached" and "blocked" spans made no call. */
export const REPLAY_MODE_ATTRIBUTE = "agenttrace.replay.mode";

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

/** The tier a prompt of `inputTokens` pays; null when the table has no price for it. */
function pricesFor(entry: PriceEntry, inputTokens: number): TokenPrices | null {
  const long = entry.longContext;
  if (long === undefined || inputTokens < long.fromInputTokens) {
    return entry;
  }
  if (long.input === undefined || long.output === undefined) {
    return null;
  }
  const prices: TokenPrices = { input: long.input, output: long.output };
  if (long.cacheRead !== undefined) prices.cacheRead = long.cacheRead;
  if (long.cacheWrite !== undefined) prices.cacheWrite = long.cacheWrite;
  return prices;
}

/**
 * What `usage` costs at `entry`'s prices, in USD, or null when the table
 * cannot say without guessing:
 *
 *   (input − cache read − cache write) × input price
 *   + cache read × cache read price + cache write × cache write price
 *   + output × output price, all per million tokens.
 *
 * Null when cache tokens were used that the entry has no price for, when
 * the cache parts add up to more than the whole prompt (the usage breaks
 * the "inputTokens includes the cache parts" contract), when the prompt is
 * long enough for a tier the table has no prices for, and when the result
 * would not fit cost_usd.
 */
export function computeCost(entry: PriceEntry, usage: TokenUsage): number | null {
  const prices = pricesFor(entry, usage.inputTokens);
  if (prices === null) {
    return null;
  }
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = usage;
  if (cacheReadTokens > 0 && prices.cacheRead === undefined) {
    return null;
  }
  if (cacheWriteTokens > 0 && prices.cacheWrite === undefined) {
    return null;
  }
  const uncached = inputTokens - cacheReadTokens - cacheWriteTokens;
  if (uncached < 0) {
    return null;
  }

  // Tokens × USD per million tokens; × 100 gives units of $0.00000001,
  // the eight decimals of cost_usd, to round to.
  const perMillion =
    uncached * prices.input +
    cacheReadTokens * (prices.cacheRead ?? 0) +
    cacheWriteTokens * (prices.cacheWrite ?? 0) +
    outputTokens * prices.output;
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
  const cacheReadTokens = tokenAttribute(span, CACHE_READ_ATTRIBUTE);
  const cacheWriteTokens = tokenAttribute(span, CACHE_CREATION_ATTRIBUTE);
  if (cacheReadTokens === null || cacheWriteTokens === null) {
    return null;
  }
  const entry = index.find(normalizeProvider(span.provider), span.model);
  if (entry === null) {
    return null;
  }
  return computeCost(entry, {
    inputTokens: span.inputTokens,
    outputTokens: span.outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
  });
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
