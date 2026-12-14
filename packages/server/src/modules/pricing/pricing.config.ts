import fs from "node:fs";
import path from "node:path";

import { createCostEstimator, type CostEstimator } from "./estimate";
import { BUILT_IN_PRICES, mergePriceTables, parsePriceTable, type PriceTable } from "./price-table";

/** GET /v1/pricing: how this server estimates costs. */
export interface PricingInfo {
  /** Whether LLM spans that report no cost get an estimated one at ingest. */
  estimating: boolean;
  /** Date of the built-in list prices (YYYY-MM-DD). */
  tableDate: string;
  /** tableDate of the AGENTTRACE_PRICES_FILE laid over them; null without one. */
  overridesTableDate: string | null;
}

export interface Pricing {
  info: PricingInfo;
  /** Null when estimation is off. */
  estimateCosts: CostEstimator | null;
}

export interface PricingEnv {
  AGENTTRACE_ESTIMATE_COSTS?: string;
  AGENTTRACE_PRICES_FILE?: string;
}

/**
 * Reads AGENTTRACE_ESTIMATE_COSTS: on unless "false" or "0". Anything but
 * true/false/1/0 stops the server at startup rather than guessing.
 */
export function parseEstimateCosts(value: string | undefined): boolean {
  const text = value?.trim().toLowerCase() ?? "";
  if (text === "" || text === "true" || text === "1") {
    return true;
  }
  if (text === "false" || text === "0") {
    return false;
  }
  throw new Error(`Invalid AGENTTRACE_ESTIMATE_COSTS value: ${value} (expected true or false)`);
}

/** Reads and checks the file AGENTTRACE_PRICES_FILE names, or throws saying what is wrong. */
export function readPricesFile(
  file: string,
  readFile: (filePath: string) => string = (filePath) => fs.readFileSync(filePath, "utf8"),
): PriceTable {
  const filePath = path.resolve(file);
  let text: string;
  try {
    text = readFile(filePath);
  } catch (error) {
    throw new Error(
      `AGENTTRACE_PRICES_FILE: cannot read ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `AGENTTRACE_PRICES_FILE: ${filePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return parsePriceTable(parsed, `AGENTTRACE_PRICES_FILE (${filePath})`);
}

/**
 * The server's cost estimation, from the built-in list prices, the prices
 * file laid over them, and the on/off switch. Read once at startup: a
 * prices file with a mistake stops the server there, with a message
 * naming the field, instead of turning into wrong costs later. The file is
 * checked even when estimation is off, so turning it on cannot fail.
 */
export function loadPricing(
  env: PricingEnv,
  readFile?: (filePath: string) => string,
): Pricing {
  const estimating = parseEstimateCosts(env.AGENTTRACE_ESTIMATE_COSTS);
  const file = env.AGENTTRACE_PRICES_FILE?.trim() ?? "";
  const overrides = file === "" ? null : readPricesFile(file, readFile);
  const entries = overrides === null ? BUILT_IN_PRICES.models : mergePriceTables(BUILT_IN_PRICES, overrides);

  return {
    info: {
      estimating,
      tableDate: BUILT_IN_PRICES.tableDate,
      overridesTableDate: overrides?.tableDate ?? null,
    },
    estimateCosts: estimating ? createCostEstimator(entries) : null,
  };
}

/** The startup log line. */
export function describePricing({ info }: Pricing): string {
  if (!info.estimating) {
    return "Cost estimation is off (AGENTTRACE_ESTIMATE_COSTS=false): spans keep the costs they report.";
  }
  const overrides =
    info.overridesTableDate === null
      ? ""
      : `, with the prices in AGENTTRACE_PRICES_FILE (dated ${info.overridesTableDate}) laid over them`;
  return `Estimating LLM costs from list prices dated ${info.tableDate}${overrides}. See docs/COSTS.md.`;
}
