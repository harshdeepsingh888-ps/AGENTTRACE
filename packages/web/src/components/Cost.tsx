import type { CostSource, PricingInfo } from "../api/types";
import { usePricing } from "../api/queries";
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

/** A signed change in cost, "≈+$0.0012" when either side is an estimate. */
export function CostDelta({ delta, source }: { delta: number | null | undefined; source: CostSource | null | undefined }) {
  return <Amount text={formatDelta(delta, formatCost)} source={source} />;
}
