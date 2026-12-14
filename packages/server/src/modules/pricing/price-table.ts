import builtInPriceData from "./prices.json";

/** USD per million tokens. */
export interface TokenPrices {
  input: number;
  output: number;
  /** Cached prompt tokens read. Absent: the provider lists no price. */
  cacheRead?: number;
  /**
   * Prompt tokens written to the cache, at the longest-lived write's price
   * (Anthropic's 1-hour write, OpenAI's 12-hour write). Absent: the provider
   * lists no price.
   */
  cacheWrite?: number;
  /**
   * Prompt tokens written to the shorter-lived cache (Anthropic's 5-minute
   * write, OpenAI's 30-minute write). Used only for a span that splits its
   * writes by lifetime; every other write pays cacheWrite.
   */
  cacheWriteShort?: number;
}

/**
 * Prices for prompts of `fromInputTokens` tokens or more (cache reads and
 * writes included). The whole request pays them, every field included.
 * Without input and output there is no price for such prompts, and they get
 * no estimate.
 */
export interface LongContextPrices extends Partial<TokenPrices> {
  fromInputTokens: number;
}

/**
 * Prices for a call the provider served on another tier or at another speed
 * (priority, flex, fast, ...): the same fields as the entry's own prices.
 * The tier's longContext replaces the entry's; when the entry has one and
 * the tier does not, prompts above the entry's threshold get no estimate.
 */
export interface TierPrices extends TokenPrices {
  longContext?: LongContextPrices;
}

export interface PriceEntry extends TokenPrices {
  /**
   * As the span names it, lowercased up to the first ".": "openai",
   * "anthropic", or any other name in a prices file.
   */
  provider: string;
  /** The model id, matched exactly (after removing one date suffix). */
  model: string;
  longContext?: LongContextPrices;
  /**
   * Keyed by the tier the span reports (agenttrace.llm.service_tier), or
   * "fast" for agenttrace.llm.speed "fast". A call on a tier not listed
   * here gets no estimate: it is never priced at the standard rates.
   */
  tiers?: Record<string, TierPrices>;
  /** Where the prices come from. Every built-in entry has one. */
  source?: string;
  /** When they were last checked there (YYYY-MM-DD). */
  verifiedOn?: string;
  note?: string;
}

export interface PriceTable {
  /** When the prices were taken (YYYY-MM-DD). */
  tableDate: string;
  models: PriceEntry[];
}

/** A prices file that does not follow the schema. The message names the file and the field. */
export class PriceTableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PriceTableError";
  }
}

const TABLE_KEYS = new Set(["tableDate", "models"]);
const ENTRY_KEYS = new Set([
  "provider",
  "model",
  "input",
  "output",
  "cacheRead",
  "cacheWrite",
  "cacheWriteShort",
  "longContext",
  "tiers",
  "source",
  "verifiedOn",
  "note",
]);
const LONG_CONTEXT_KEYS = new Set(["fromInputTokens", "input", "output", "cacheRead", "cacheWrite", "cacheWriteShort"]);
const TIER_KEYS = new Set(["input", "output", "cacheRead", "cacheWrite", "cacheWriteShort", "longContext"]);
const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
/** A tier as a span names it; "default" and "standard" mean the entry's own prices. */
const TIER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const STANDARD_TIER_NAMES = new Set(["default", "standard"]);
const MAX_TIER_NAME_LENGTH = 64;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
/** model and provider share the span's 256-character label limit. */
const MAX_ID_LENGTH = 256;
/** Far above any list price; a larger number is a typo. */
const MAX_PRICE = 100_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDate(value: unknown): value is string {
  if (typeof value !== "string" || !DATE_PATTERN.test(value)) {
    return false;
  }
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(value);
}

/** Collects every problem, so a broken file is fixed in one pass. */
class Problems {
  readonly list: string[] = [];

  add(path: string, message: string): void {
    this.list.push(`${path} ${message}`);
  }

  unknownKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>, path: string): void {
    for (const key of Object.keys(record)) {
      if (!allowed.has(key)) {
        this.add(`${path}.${key}`, "is not a known field");
      }
    }
  }

  price(record: Record<string, unknown>, key: string, path: string, required: boolean): number | undefined {
    const value = record[key];
    if (value === undefined) {
      if (required) {
        this.add(`${path}.${key}`, "is required");
      }
      return undefined;
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_PRICE) {
      this.add(`${path}.${key}`, `must be a number of USD per million tokens, from 0 to ${MAX_PRICE}`);
      return undefined;
    }
    return value;
  }

  text(record: Record<string, unknown>, key: string, path: string): string | undefined {
    const value = record[key];
    if (value === undefined) {
      return undefined;
    }
    if (typeof value !== "string" || value.trim() === "") {
      this.add(`${path}.${key}`, "must be a non-empty string");
      return undefined;
    }
    return value;
  }
}

interface CachePrices {
  cacheRead?: number;
  cacheWrite?: number;
  cacheWriteShort?: number;
}

/** cacheRead, cacheWrite and cacheWriteShort; cacheWriteShort only next to cacheWrite. */
function readCachePrices(record: Record<string, unknown>, path: string, problems: Problems): CachePrices {
  const prices: CachePrices = {};
  const cacheRead = problems.price(record, "cacheRead", path, false);
  const cacheWrite = problems.price(record, "cacheWrite", path, false);
  const cacheWriteShort = problems.price(record, "cacheWriteShort", path, false);
  if (record.cacheWriteShort !== undefined && record.cacheWrite === undefined) {
    problems.add(`${path}.cacheWriteShort`, "needs cacheWrite, the longest-lived write's price, next to it");
  }
  if (cacheRead !== undefined) prices.cacheRead = cacheRead;
  if (cacheWrite !== undefined) prices.cacheWrite = cacheWrite;
  if (cacheWriteShort !== undefined) prices.cacheWriteShort = cacheWriteShort;
  return prices;
}

function readLongContext(value: unknown, path: string, problems: Problems): LongContextPrices | undefined {
  if (!isRecord(value)) {
    problems.add(path, "must be an object");
    return undefined;
  }
  problems.unknownKeys(value, LONG_CONTEXT_KEYS, path);
  const from = value.fromInputTokens;
  if (typeof from !== "number" || !Number.isSafeInteger(from) || from < 1) {
    problems.add(`${path}.fromInputTokens`, "must be a whole number of prompt tokens, 1 or more");
  }
  const hasPrices = value.input !== undefined || value.output !== undefined;
  const input = problems.price(value, "input", path, hasPrices);
  const output = problems.price(value, "output", path, hasPrices);
  const cache = readCachePrices(value, path, problems);
  if (!hasPrices && (value.cacheRead !== undefined || value.cacheWrite !== undefined || value.cacheWriteShort !== undefined)) {
    problems.add(path, "has cache prices but no input and output prices");
  }

  const long: LongContextPrices = { fromInputTokens: typeof from === "number" ? from : 0 };
  if (input !== undefined) long.input = input;
  if (output !== undefined) long.output = output;
  return { ...long, ...cache };
}

function readTier(value: unknown, path: string, problems: Problems): TierPrices | undefined {
  if (!isRecord(value)) {
    problems.add(path, "must be an object of prices");
    return undefined;
  }
  problems.unknownKeys(value, TIER_KEYS, path);
  const input = problems.price(value, "input", path, true);
  const output = problems.price(value, "output", path, true);
  const cache = readCachePrices(value, path, problems);
  const longContext = value.longContext === undefined ? undefined : readLongContext(value.longContext, `${path}.longContext`, problems);
  if (input === undefined || output === undefined) {
    return undefined;
  }
  const tier: TierPrices = { input, output, ...cache };
  if (longContext !== undefined) tier.longContext = longContext;
  return tier;
}

function readTiers(value: unknown, path: string, problems: Problems): Record<string, TierPrices> | undefined {
  if (!isRecord(value)) {
    problems.add(path, 'must be an object of tiers, e.g. { "priority": { "input": 1, "output": 2 } }');
    return undefined;
  }
  const tiers: Record<string, TierPrices> = {};
  for (const [name, prices] of Object.entries(value)) {
    if (STANDARD_TIER_NAMES.has(name)) {
      problems.add(`${path}.${name}`, "is the entry's own prices: put them on the entry, not under tiers");
      continue;
    }
    if (!TIER_NAME_PATTERN.test(name) || name.length > MAX_TIER_NAME_LENGTH) {
      problems.add(`${path}.${name}`, `is not a tier name: lowercase, as the provider reports it, ${MAX_TIER_NAME_LENGTH} characters at most`);
      continue;
    }
    const tier = readTier(prices, `${path}.${name}`, problems);
    if (tier !== undefined) {
      tiers[name] = tier;
    }
  }
  return tiers;
}

function readEntry(value: unknown, path: string, problems: Problems): PriceEntry | null {
  if (!isRecord(value)) {
    problems.add(path, "must be an object");
    return null;
  }
  const before = problems.list.length;
  problems.unknownKeys(value, ENTRY_KEYS, path);

  const { provider, model } = value;
  if (typeof provider !== "string" || !PROVIDER_PATTERN.test(provider) || provider.length > MAX_ID_LENGTH) {
    problems.add(
      `${path}.provider`,
      'must be a lowercase provider name without dots, as spans name it up to the first "." (e.g. "openai")',
    );
  }
  if (typeof model !== "string" || model.trim() !== model || model === "" || model.length > MAX_ID_LENGTH) {
    problems.add(`${path}.model`, `must be a model id: non-empty, no surrounding spaces, ${MAX_ID_LENGTH} characters at most`);
  }
  const input = problems.price(value, "input", path, true);
  const output = problems.price(value, "output", path, true);
  const cache = readCachePrices(value, path, problems);
  const longContext = value.longContext === undefined ? undefined : readLongContext(value.longContext, `${path}.longContext`, problems);
  const tiers = value.tiers === undefined ? undefined : readTiers(value.tiers, `${path}.tiers`, problems);
  const source = problems.text(value, "source", path);
  const note = problems.text(value, "note", path);
  if (value.verifiedOn !== undefined && !isDate(value.verifiedOn)) {
    problems.add(`${path}.verifiedOn`, "must be a date, YYYY-MM-DD");
  }

  if (problems.list.length > before || input === undefined || output === undefined) {
    return null;
  }
  const entry: PriceEntry = { provider: provider as string, model: model as string, input, output, ...cache };
  if (longContext !== undefined) entry.longContext = longContext;
  if (tiers !== undefined) entry.tiers = tiers;
  if (source !== undefined) entry.source = source;
  if (typeof value.verifiedOn === "string") entry.verifiedOn = value.verifiedOn;
  if (note !== undefined) entry.note = note;
  return entry;
}

/**
 * Checks a parsed prices file against the schema and returns it typed.
 * Throws a PriceTableError naming `origin` and listing every problem.
 */
export function parsePriceTable(value: unknown, origin: string): PriceTable {
  const problems = new Problems();
  if (!isRecord(value)) {
    throw new PriceTableError(`${origin}: must be a JSON object with "tableDate" and "models"`);
  }
  problems.unknownKeys(value, TABLE_KEYS, "");
  if (!isDate(value.tableDate)) {
    problems.add("tableDate", "must be a date, YYYY-MM-DD");
  }
  const models: PriceEntry[] = [];
  if (!Array.isArray(value.models)) {
    problems.add("models", "must be an array");
  } else {
    const seen = new Map<string, number>();
    value.models.forEach((item: unknown, index: number) => {
      const entry = readEntry(item, `models[${index}]`, problems);
      if (entry === null) {
        return;
      }
      const key = priceKey(entry.provider, entry.model);
      const first = seen.get(key);
      if (first !== undefined) {
        problems.add(`models[${index}]`, `repeats ${entry.provider} ${entry.model} from models[${first}]`);
        return;
      }
      seen.set(key, index);
      models.push(entry);
    });
  }

  if (problems.list.length > 0) {
    const shown = problems.list.slice(0, 20).map((problem) => `  - ${problem.replace(/^\./, "")}`);
    const more = problems.list.length > 20 ? [`  - and ${problems.list.length - 20} more`] : [];
    throw new PriceTableError([`${origin} is not a valid prices file:`, ...shown, ...more].join("\n"));
  }
  return { tableDate: value.tableDate as string, models };
}

export function priceKey(provider: string, model: string): string {
  return `${provider}\u0000${model}`;
}

/**
 * The built-in entries with `overrides` laid over them: an override
 * replaces the built-in entry for the same provider and model whole, and
 * adds the ones the built-in table lacks.
 */
export function mergePriceTables(builtIn: PriceTable, overrides: PriceTable): PriceEntry[] {
  const merged = new Map(builtIn.models.map((entry) => [priceKey(entry.provider, entry.model), entry]));
  for (const entry of overrides.models) {
    merged.set(priceKey(entry.provider, entry.model), entry);
  }
  return [...merged.values()];
}

/** List prices from the providers' official pages; see docs/COSTS.md. */
export const BUILT_IN_PRICES: PriceTable = parsePriceTable(builtInPriceData, "the built-in price table");
