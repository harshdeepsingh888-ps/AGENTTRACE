import type { JsonObject, SpanBase } from "../api/types";

/**
 * What a span's estimate was based on, and why a span has none, in words.
 * The server decides both when it stores the span (docs/COSTS.md); this
 * only words its decision, filling in the tier or speed the span names.
 */

export const SERVICE_TIER_ATTRIBUTE = "agenttrace.llm.service_tier";
export const SPEED_ATTRIBUTE = "agenttrace.llm.speed";
const CACHE_WRITE_ATTRIBUTE = "gen_ai.usage.cache_creation.input_tokens";

/** Writes split by cache lifetime, as the server reads them: shorter-lived first. */
const CACHE_WRITE_SPLITS = [
  {
    short: "anthropic.usage.cache_creation.ephemeral_5m_input_tokens",
    long: "anthropic.usage.cache_creation.ephemeral_1h_input_tokens",
    labels: ["5m", "1h"],
  },
  {
    short: "openai.usage.cache_creation.ttl_30m_input_tokens",
    long: "openai.usage.cache_creation.ttl_12h_input_tokens",
    labels: ["30m", "12h"],
  },
] as const;

/** Values that mean the provider's standard prices, as the server reads them. */
const STANDARD: Record<string, ReadonlySet<string>> = {
  [SERVICE_TIER_ATTRIBUTE]: new Set(["default", "standard"]),
  [SPEED_ATTRIBUTE]: new Set(["standard"]),
};

/** The codes the server sends today (docs/INGESTION_API.md). */
export const COST_NOTES = [
  "no_model",
  "no_token_count",
  "cache_count_invalid",
  "cache_exceeds_input",
  "unknown_model",
  "tier_invalid",
  "tier_unpriced",
  "long_context_unpriced",
  "cache_read_unpriced",
  "cache_write_unpriced",
  "too_large",
] as const;
export type CostNote = (typeof COST_NOTES)[number];

const NOTES: Record<CostNote, { short: string; long: string }> = {
  no_model: { short: "no model named", long: "The span names no model, so there is no list price to look up." },
  no_token_count: {
    short: "a token count is missing",
    long: "The span has its input or its output token count, not both.",
  },
  cache_count_invalid: {
    short: "a cache token count is malformed",
    long: "A cache read or write attribute is not a whole, non-negative number of tokens.",
  },
  cache_exceeds_input: {
    short: "cache tokens exceed the input",
    long: "The cache reads and writes add up to more than the input tokens, which should include them.",
  },
  unknown_model: {
    short: "no list price for this model",
    long: "The price table has no entry for this model (and provider).",
  },
  tier_invalid: {
    short: "the service tier or speed is malformed",
    long: "The service tier or speed attribute is not text.",
  },
  tier_unpriced: {
    short: "no list price for this tier or speed",
    long: "The price table has no prices for this model at this service tier or speed.",
  },
  long_context_unpriced: {
    short: "no list price for a prompt this long",
    long: "The prompt is long enough for long-context prices the table does not have for this model.",
  },
  cache_read_unpriced: {
    short: "no list price for cache reads",
    long: "The span read from the cache, and the table has no cache-read price for this model.",
  },
  cache_write_unpriced: {
    short: "no list price for cache writes",
    long: "The span wrote to the cache, and the table has no cache-write price for this model.",
  },
  too_large: { short: "the estimate is too large", long: "The estimate is larger than a cost can hold." },
};

function isKnown(note: string): note is CostNote {
  return Object.hasOwn(NOTES, note);
}

/** At most 40 characters of a client-sent value, for a sentence. */
function shortValue(value: string): string {
  return value.length > 40 ? `${value.slice(0, 39)}…` : value;
}

/** A non-standard text value of `key`, or null. */
function nonStandard(attributes: JsonObject | undefined, key: string): string | null {
  const value = attributes?.[key];
  return typeof value === "string" && STANDARD[key]?.has(value) !== true ? value : null;
}

/**
 * Why the span has no estimate, in a few words: "no list price for the
 * priority tier". `attributes` (absent until the span's detail loads) fill
 * in the tier or speed the span named.
 */
export function costNoteText(note: string, attributes?: JsonObject): string {
  if (!isKnown(note)) {
    return "no estimate";
  }
  if (note === "tier_unpriced") {
    const tier = nonStandard(attributes, SERVICE_TIER_ATTRIBUTE);
    const speed = nonStandard(attributes, SPEED_ATTRIBUTE);
    if (tier !== null && speed !== null) {
      return `no list price for the ${shortValue(tier)} tier at ${shortValue(speed)} speed`;
    }
    if (tier !== null) {
      return `no list price for the ${shortValue(tier)} tier`;
    }
    if (speed !== null) {
      return `no list price at ${shortValue(speed)} speed`;
    }
  }
  return NOTES[note].short;
}

/** The tooltip for a note: the reason in a sentence. */
export function costNoteTitle(note: string): string {
  return isKnown(note)
    ? `No cost estimate. ${NOTES[note].long}`
    : `No cost estimate (${shortValue(note)}).`;
}

/** The non-standard tier and speed a span names, for its estimate: ["priority"]. */
export function pricingTerms(attributes: JsonObject | undefined): string[] {
  return [SERVICE_TIER_ATTRIBUTE, SPEED_ATTRIBUTE]
    .map((key) => nonStandard(attributes, key))
    .filter((value): value is string => value !== null)
    .map(shortValue);
}

function count(attributes: JsonObject, key: string): number | null {
  const value = attributes[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * "writes: 600 × 5m, 400 × 1h": the cache writes by lifetime that the span
 * reports, when exactly one provider's pair is on it and adds up to its
 * cache writes, the split the server reads. Otherwise the server priced
 * every write at the longest-lived price, and a split would mislead. (A
 * model whose writes cost the same whatever their lifetime pays one price
 * for both parts.)
 */
export function cacheWriteSplit(attributes: JsonObject | undefined): string | null {
  if (attributes === undefined) {
    return null;
  }
  const writes = count(attributes, CACHE_WRITE_ATTRIBUTE);
  if (writes === null || writes === 0) {
    return null;
  }
  const exact = CACHE_WRITE_SPLITS.flatMap((split) => {
    const short = count(attributes, split.short);
    const long = count(attributes, split.long);
    return short !== null && long !== null && short + long === writes ? [{ short, long, labels: split.labels }] : [];
  });
  if (exact.length !== 1 || exact[0] === undefined) {
    return null;
  }
  const { short, long, labels } = exact[0];
  const parts = [
    [short, labels[0]],
    [long, labels[1]],
  ] as const;
  return `writes: ${parts
    .filter(([tokens]) => tokens > 0)
    .map(([tokens, label]) => `${tokens.toLocaleString("en-US")} × ${label}`)
    .join(", ")}`;
}

/** A trace's LLM calls, as its summary counts them. */
export interface LlmCallCounts {
  llmSpanCount?: number | undefined;
  unpricedLlmSpanCount?: number | undefined;
  unpricedCostNote?: string | null | undefined;
}

/**
 * How much of a trace's LLM cost is unknown: "3 of 27 LLM calls
 * unpriced", "3 unpriced" when `compact`, with a sentence for the tooltip
 * that names the most common reason in the span panel's words. Null when
 * every LLM call that ran is priced, or the server does not count them.
 */
export function unpricedCalls(
  trace: LlmCallCounts,
  compact = false,
): { text: string; title: string } | null {
  const unpriced = trace.unpricedLlmSpanCount ?? 0;
  if (unpriced <= 0) {
    return null;
  }
  const total = Math.max(trace.llmSpanCount ?? unpriced, unpriced);
  const calls = (count: number) => `${count.toLocaleString("en-US")} LLM ${count === 1 ? "call" : "calls"}`;
  const text = compact
    ? `${unpriced.toLocaleString("en-US")} unpriced`
    : `${unpriced.toLocaleString("en-US")} of ${calls(total)} unpriced`;
  const one = unpriced === 1;
  const sentence = `${unpriced.toLocaleString("en-US")} of ${calls(total)} ${one ? "has" : "have"} token counts but no cost, so the total leaves ${one ? "it" : "them"} out.`;
  const note = trace.unpricedCostNote ?? null;
  const reason = note === null ? "" : ` ${one ? "Why" : "Most often"}: ${costNoteText(note)}.`;
  return { text, title: `${sentence}${reason}` };
}

/** What a span outline carries to tell whether its trace's cost leaves it out. */
export type CallCost = Pick<SpanBase, "kind" | "costUsd" | "inputTokens" | "outputTokens"> & {
  costNote?: string | null | undefined;
  replayMode?: string | null | undefined;
};

/**
 * Whether the trace's cost leaves this span out: an LLM call that was
 * made (not a replay's served or blocked step) and reports token counts,
 * but has no cost. The rule unpricedLlmSpanCount counts by, so it also
 * finds calls stored before cost notes or with estimation off. A server
 * that does not send replayMode cannot tell a served step apart; there
 * only the spans with a cost note count, which are all calls that were made.
 */
export function isUnpricedCall(span: CallCost): boolean {
  if ((span.costNote ?? null) !== null) {
    return true;
  }
  if (span.replayMode === undefined) {
    return false;
  }
  return (
    span.kind === "llm" &&
    span.costUsd === null &&
    (span.inputTokens !== null || span.outputTokens !== null) &&
    (span.replayMode === null || span.replayMode === "live")
  );
}

/**
 * Why an unpriced call has no cost, in the span panel's short words; "no
 * cost recorded" for one with no note, stored before cost notes or with
 * estimation off, where the panel shows only "—".
 */
export function unpricedReason(span: Pick<CallCost, "costNote">): string {
  const note = span.costNote ?? null;
  return note === null ? "no cost recorded" : costNoteText(note);
}

/**
 * For a diff of two traces: "The totals leave out 3 LLM calls with no
 * price (2 in base, 1 in head)." Null when neither trace leaves a call
 * out, or the server does not count them.
 */
export function unpricedCaution(base: LlmCallCounts, head: LlmCallCounts): string | null {
  const inBase = Math.max(base.unpricedLlmSpanCount ?? 0, 0);
  const inHead = Math.max(head.unpricedLlmSpanCount ?? 0, 0);
  const total = inBase + inHead;
  if (total === 0) {
    return null;
  }
  const count = (value: number) => value.toLocaleString("en-US");
  const where =
    inBase > 0 && inHead > 0 ? `${count(inBase)} in base, ${count(inHead)} in head` : inBase > 0 ? "in base" : "in head";
  return `The totals leave out ${count(total)} LLM ${total === 1 ? "call" : "calls"} with no price (${where}).`;
}
