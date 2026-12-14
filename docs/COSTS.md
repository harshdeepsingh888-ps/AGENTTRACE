# Estimated costs

Most LLM clients report tokens but not dollars. When a span is an LLM call
with a model and token counts but no cost, the server works the cost out
from the model's list price as it stores the span, and marks it as an
estimate. This covers every way spans arrive: both SDKs, OTLP and plain
HTTP.

- [When a cost is estimated](#when-a-cost-is-estimated)
- [How it is worked out](#how-it-is-worked-out)
- [The prices](#the-prices)
- [In the API and the viewer](#in-the-api-and-the-viewer)
- [Your own prices](#your-own-prices)
- [Turning it off](#turning-it-off)
- [Existing traces](#existing-traces)
- [Limits](#limits)
- [Updating the table](#updating-the-table)

## When a cost is estimated

A span gets an estimate when all of these hold:

- its `kind` is `"llm"`;
- it has no `costUsd` (absent or `null`);
- it has a `model`, `inputTokens` and `outputTokens`;
- the price table has that model, for the span's `provider` (see
  [matching](#matching));
- it is not a step a replay served from its recording or blocked:
  `agenttrace.replay.mode` is absent or `"live"`. A served step made no
  call, so it costs nothing, and it stays without a cost.

**A reported cost always wins.** A `costUsd` the client sends, `0`
included, is stored as it is and marked `"reported"`.

Spans that fail any of these keep `costUsd: null`. The server never
guesses: an unknown model, a provider not in the table (Azure, OpenRouter,
a local model), or usage the table has no price for all mean no
estimate.

### Matching

The span's `model` is looked up:

1. by its exact id;
2. if not found, without one trailing snapshot date, `-YYYY-MM-DD` or
   `-YYYYMMDD`. `gpt-4o-mini-2024-07-18` matches `gpt-4o-mini` and
   `claude-haiku-4-5-20251001` matches `claude-haiku-4-5`.

There is no prefix or fuzzy matching: `gpt-4o` never matches
`gpt-4o-mini`, or the reverse, and case counts.

The `provider` must match when the span has one. It is compared
lowercased and up to its first `.`, so the Vercel AI SDK's `openai.chat`
counts as `openai`. Without a provider, the model id alone decides,
unless two providers in the table share it.

## How it is worked out

`inputTokens` is the **whole** prompt, cache reads and writes included,
as the SDKs report it. The cache parts come from the OpenTelemetry GenAI
attributes `gen_ai.usage.cache_read.input_tokens` and
`gen_ai.usage.cache_creation.input_tokens`; absent means 0.

```
cost = ( (inputTokens − cache read − cache write) × input price
       + cache read  × cache-read price
       + cache write × cache-write price
       + outputTokens × output price ) / 1,000,000
```

Prices are USD per million tokens. The result is rounded to 8 decimal
places, as `costUsd` is stored.

There is no estimate when:

- cache tokens were read or written and the table has no price for that
  (the provider lists none for the model);
- the cache parts add up to more than `inputTokens`, which breaks the
  contract above;
- a cache attribute is not a whole number of tokens;
- the prompt is long enough for a long-context tier the table has no
  prices for (see below).

**Cache writes** are priced at the longest-lived cache write the provider
lists: Anthropic's 1-hour write (2× the input price; the 5-minute write is
1.25×) and OpenAI's 12-hour write. Spans do not say which kind of write was
made, so an estimate may be above the real cost, never below.

**Long-context tiers.** Some models charge more for a long prompt, and the
whole request pays the higher prices. The threshold counts every prompt
token, cache reads and writes included:

- Claude Haiku 5.5: prompts over 100,000 tokens.
- OpenAI models with a long-context price: prompts over 272,000 tokens.
  Where the pricing page shows no long-context price, such prompts get no
  estimate.
- Claude Sonnet 4 and Sonnet 4.5: the pricing page gives no prices above
  their 200,000-token context window, so longer prompts get no estimate.

## The prices

The built-in table is
[`packages/server/src/modules/pricing/prices.json`](../packages/server/src/modules/pricing/prices.json).
Its `tableDate` is **2026-12-14**. Every entry names its source and the
date it was checked there. Only the providers' own pricing pages count:

- OpenAI: <https://developers.openai.com/api/docs/pricing>
- Anthropic: <https://platform.claude.com/docs/en/about-claude/pricing>

The table holds the standard-tier price of every chat and text model on
those pages, legacy models still listed included (`gpt-4o` and
`gpt-4o-mini`, which the examples use). Left out:

- models whose listed price is promotional (OpenAI's healthcare and
  `gpt-6-rosalind` and `*-astra-law` models, priced so "at least through
  December 31, 2026");
- embedding, moderation, image, audio, realtime, transcription and
  speech models;
- fine-tuned models.

A snapshot id is assumed to cost what its undated id costs: the table
lists `gpt-4o`, so `gpt-4o-2024-05-13` gets `gpt-4o`'s price. Where a
provider prices an older snapshot differently, add it to the table or to
[your own prices](#your-own-prices).

Claude Opus 4, Opus 4.1 and Sonnet 4 are retired on the Claude API but
still on its pricing page. They match by their dated ids and by their
former aliases, `claude-opus-4-0`, `claude-opus-4-1` and
`claude-sonnet-4-0`.

## In the API and the viewer

Spans, trace summaries and the diff carry `costSource` next to `costUsd`:
`"reported"`, `"estimated"`, or `null` when there is no cost. A trace
total, or a diff total or saving, that counts any estimate is
`"estimated"`. See [INGESTION_API.md](INGESTION_API.md#trace-summary).

`GET /v1/pricing` says whether the server estimates, and from which
prices:

```json
{ "estimating": true, "tableDate": "2026-12-14", "overridesTableDate": null }
```

The viewer shows an estimate with `≈`, for example `≈$0.000048`. Hover
over it for the date of the prices: "Estimated from list prices dated
2026-12-14". That is the date of the prices the server uses **now**. An
estimate is made once, when the span is stored, and does not change when
the table does, so an older estimate may come from an older table.

## Your own prices

Set `AGENTTRACE_PRICES_FILE` to a JSON file with the same schema as the
built-in table, for negotiated prices or models the table does not have:

```json
{
  "tableDate": "2027-01-05",
  "models": [
    { "provider": "openai", "model": "gpt-4o", "input": 2, "output": 8, "cacheRead": 1 },
    { "provider": "azure", "model": "gpt-4o", "input": 2.75, "output": 11, "note": "our contract" },
    {
      "provider": "anthropic",
      "model": "claude-haiku-5-5",
      "input": 0.08,
      "output": 0.4,
      "cacheRead": 0.008,
      "cacheWrite": 0.16,
      "longContext": { "fromInputTokens": 100001, "input": 0.4, "output": 2, "cacheRead": 0.04, "cacheWrite": 0.8 }
    }
  ]
}
```

- Prices are USD per million tokens. `input` and `output` are required;
  leave out `cacheRead` or `cacheWrite` when there is no such price, and
  spans that use the cache then get no estimate.
- `longContext` prices prompts of `fromInputTokens` tokens or more.
  Without `input` and `output` in it, such prompts get no estimate.
- `provider` is lowercase, as spans name it up to the first `.`; any
  provider is allowed.
- `source`, `verifiedOn` (YYYY-MM-DD) and `note` are optional.
- An entry replaces the built-in entry with the same `provider` and
  `model` whole, and other entries are added. Everything else in the
  built-in table stays.

The file is checked when the server starts. If it cannot be read, is not
JSON or does not follow the schema, the server does not start, and the
error names the file and every field at fault:

```
AGENTTRACE_PRICES_FILE (/etc/agenttrace/prices.json) is not a valid prices file:
  - models[1].output is required
  - models[2].provider must be a lowercase provider name without dots, as spans name it up to the first "." (e.g. "openai")
```

A relative path is resolved from the server's working directory; with
Docker, mount the file into the container and give its path there. The
startup log says which prices are in use. The file is read once: restart
the server after changing it.

## Turning it off

`AGENTTRACE_ESTIMATE_COSTS=false` (or `0`) turns estimation off: spans
keep the costs they report, and the rest have none. `true`, `1` or unset
turns it on. Any other value stops the server at startup. A prices file
is still checked when estimation is off.

## Existing traces

Estimates are made when spans arrive. Spans stored before this version
are not updated, and there is no backfill: their cost stays as it was
(`null` for most LLM calls), and a cost they have reads as
`"reported"`.

## Limits

An estimate is the list price of the tokens a span reports, not a bill.
It does not know about:

- batch, flex, priority, fast or other non-standard tiers;
- data-residency and regional pricing (for example OpenAI's regional
  processing uplift, or Anthropic's US-only inference at 1.1×);
- discounts, credits, committed-use or negotiated prices (use
  [your own prices](#your-own-prices));
- exchange rates: everything is in USD;
- charges that are not per token: web search and other built-in tools,
  code execution, storage;
- which cache write was made (estimates assume the longest-lived one);
- usage counted another way: an exporter whose input tokens leave out the
  cached ones (Anthropic's API reports them apart) gets an estimate that
  is too low, or none when the cache parts are the larger. The AgentTrace
  SDKs count the whole prompt.

## Updating the table

1. Check every price against the two official pages, standard tier only.
   Leave a model out rather than guess.
2. Edit `prices.json`: set each changed entry's `verifiedOn` and the
   table's `tableDate` to the day you checked.
3. Run the server tests: `npm test -w @agenttrace/server`. They check the
   schema, the sources and the dates.
