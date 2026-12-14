import type { CostSource, JsonObject, PricingInfo, SpanBase } from "../api/types";
import { usePricing } from "../api/queries";
import {
  cacheWriteSplit,
  costNoteText,
  costNoteTitle,
  pricingTerms,
  unpricedCalls,
  type LlmCallCounts,
} from "../lib/costNotes";
import { formatCost, formatDelta } from "../lib/format";

/**
 * What an estimated cost is based on, for its tooltip. The dates are those
 * of the prices the server uses now, which may be newer than the ones a
 * stored estimate was made with.
 */
export function estimateNote(pricing: PricingInfo | undefined): string {
  if (pricing === undefined) {
    return "Estimated from list prices";
  }
  const listPrices = `Estimated from list prices dated ${pricing.tableDate}`;
  return pricing.overridesTableDate === null
    ? listPrices
    : `${listPrices} and the server's prices file dated ${pricing.overridesTableDate}`;
}

/** "≈" in front of an amount; a dash or "no change" stays as it is. */
export function approximate(text: string, estimated: boolean): string {
  return estimated && /^[$<+−]/.test(text) ? `≈${text}` : text;
}

function Estimated({ text }: { text: string }) {
  const pricing = usePricing();
  return (
    <span title={estimateNote(pricing.data)} className="cursor-help" data-cost-source="estimated">
      {text}
    </span>
  );
}

/** A formatted amount, marked "≈" with a tooltip when it is (or counts) an estimate. */
function Amount({ text, source }: { text: string; source: CostSource | null | undefined }) {
  const marked = approximate(text, source === "estimated");
  // Only an estimate asks the server for its price dates.
  return marked === text ? <>{text}</> : <Estimated text={marked} />;
}

/** "$0.0018", "≈$0.000048" for an estimate, or a dash when there is no cost. */
export function Cost({ usd, source }: { usd: number | null | undefined; source: CostSource | null | undefined }) {
  return <Amount text={formatCost(usd)} source={source} />;
}

/**
 * A span's cost and what the server based it on: "≈$0.012 · fast", with
 * the cache writes the span reports by lifetime under it. Without a
 * cost, the server's reason for having no estimate, muted, or a dash.
 * `attributes` arrive with the span's detail; until then only the amount
 * or the bare reason shows.
 */
export function SpanCost({
  span,
  attributes,
}: {
  span: Pick<SpanBase, "costUsd" | "costSource" | "costNote">;
  attributes: JsonObject | undefined;
}) {
  if (span.costUsd === null) {
    const note = span.costNote ?? null;
    if (note === null) {
      return <>{formatCost(null)}</>;
    }
    return (
      <span className="cursor-help text-gray-500" title={costNoteTitle(note)} data-cost-note={note}>
        {costNoteText(note, attributes)}
      </span>
    );
  }
  const estimated = span.costSource === "estimated";
  const terms = estimated ? pricingTerms(attributes) : [];
  const split = estimated ? cacheWriteSplit(attributes) : null;
  return (
    <span>
      <Cost usd={span.costUsd} source={span.costSource} />
      {terms.map((term, index) => (
        <span key={index} className="text-gray-500">
          {` · ${term}`}
        </span>
      ))}
      {split !== null && <span className="block text-xs text-gray-500">{split}</span>}
    </span>
  );
}

/**
 * " · 3 of 27 LLM calls unpriced" after a trace's cost, " · 3 unpriced"
 * when `compact`, muted, with the most common reason on hover; nothing
 * when the total leaves no LLM call out. With `onJump`, the count is a
 * button that goes to the first of them.
 */
export function UnpricedCalls({
  trace,
  compact = false,
  onJump,
}: {
  trace: LlmCallCounts;
  compact?: boolean;
  onJump?: (() => void) | undefined;
}) {
  const unpriced = unpricedCalls(trace, compact);
  if (unpriced === null) {
    return null;
  }
  if (onJump !== undefined) {
    return (
      <span className="text-gray-500 dark:text-gray-400" data-unpriced-llm-calls="">
        {" · "}
        <button
          type="button"
          onClick={onJump}
          title={`${unpriced.title} Click to go to the first one.`}
          className="underline decoration-dotted underline-offset-2 hover:text-gray-700 dark:hover:text-gray-200"
        >
          {unpriced.text}
        </button>
      </span>
    );
  }
  return (
    <span className="cursor-help text-gray-500 dark:text-gray-400" title={unpriced.title} data-unpriced-llm-calls="">
      {` · ${unpriced.text}`}
    </span>
  );
}

/** A signed change in cost, "≈+$0.0012" when either side is an estimate. */
export function CostDelta({ delta, source }: { delta: number | null | undefined; source: CostSource | null | undefined }) {
  return <Amount text={formatDelta(delta, formatCost)} source={source} />;
}
