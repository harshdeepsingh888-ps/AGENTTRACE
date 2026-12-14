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
`gen_ai.usage.cache_creation.input_tokens`; absent means 0. Over OTLP, a
few other names for them are read too
([INGESTION_API.md](INGESTION_API.md#other-names-over-otlp)).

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
  prices for (see below);
- the call was served on a service tier or at a speed the table has no
  prices for (see [tiers](#service-tiers-and-speed)).

**Cache writes** have two prices: Anthropic's 5-minute and 1-hour writes,
OpenAI's 30-minute and 12-hour writes. When a span says how its writes
split, each part pays its own price. That needs both attributes of one
provider's pair, each a whole number of tokens, adding up exactly to
`gen_ai.usage.cache_creation.input_tokens`:

| Provider | Shorter-lived writes | Longest-lived writes |
| --- | --- | --- |
| Anthropic | `anthropic.usage.cache_creation.ephemeral_5m_input_tokens` | `anthropic.usage.cache_creation.ephemeral_1h_input_tokens` |
| OpenAI | `openai.usage.cache_creation.ttl_30m_input_tokens` | `openai.usage.cache_creation.ttl_12h_input_tokens` |

Otherwise (no split, one half of it, parts that do not add up, or both
providers' pairs at once) every write is priced at the longest-lived
write, so the estimate may be above the real cost, never below. The
AgentTrace SDKs record the split whenever the provider reports it
([INGESTION_API.md](INGESTION_API.md#reserved-attributes)).

OpenAI models before GPT-5.6 have no cache-write charge (the
[prompt-caching guide](https://developers.openai.com/api/docs/guides/prompt-caching):
GPT-5.5, GPT-5.5 Pro and earlier models), so their entries list the input
price as the write price, on every tier and in long context. The
specialized `gpt-5.5-cyber-preview` and `gpt-rosalind-*` models, whose page
rows list no write price and which the guide does not name, have none:
their cache writes get no estimate.

**Long-context tiers.** Some models charge more for a long prompt, and the
whole request pays the higher prices. The threshold counts every prompt
token, cache reads and writes included:

- Claude Haiku 5.5: prompts over 100,000 tokens.
- OpenAI models with a long-context price: prompts over 272,000 tokens.
  Where the pricing page shows no long-context price, such prompts get no
  estimate.
- Claude Sonnet 4 and Sonnet 4.5: the pricing page gives no prices above
  their 200,000-token context window, so longer prompts get no estimate.

### Service tiers and speed

The span's `agenttrace.llm.service_tier` (the tier the provider says
served the call) and `agenttrace.llm.speed` (Anthropic's speed mode) pick
the prices:

- **Standard**: the tier is absent, `"default"` or `"standard"`, and the
  speed is absent or `"standard"`. Priced as above.
- **Any other tier, or the speed `"fast"`**: priced only from that tier's
  prices in the table, never from the standard ones. A tier the table has
  no prices for for that model, an unknown tier and an unknown speed all
  get no estimate. Values are compared as sent: `"Priority"` is not
  `"priority"`.
- A speed of `"fast"` on a tier other than standard gets no estimate: no
  pricing page gives that combination.

A tier has its own long-context prices where the page gives them, with the
same threshold. Where it does not (the page shows `-`), a prompt over the
threshold gets no estimate; below it, the tier's prices apply.

The built-in tiers:

| Provider | Tier | Prices from |
| --- | --- | --- |
| OpenAI | `"priority"`, `"fast"` | The Fast table. Priority processing was renamed Fast mode on 2026-07-30; GPT-5.6 and earlier models still report `"priority"` |
| OpenAI | `"ultrafast"` | The Ultrafast table |
| OpenAI | `"flex"` | The Batch/Flex tables, for the models the page lists as supporting Flex. GPT-6.3 Astra, GPT-6.2 Astra and GPT-6.2 Sol do not support it |
| Anthropic | speed `"fast"` | The fast-mode table: Claude Fable 5.2, Mythos 5.2, Opus 5.5 and Opus 5. The page says caching multipliers apply on top of fast-mode prices and that fast-mode prices apply across the full context window, so the cache prices are the fast input price times the model's cache multipliers, and there is no long-context price. Each entry's `note` gives the multipliers |

Not priced, so no estimate: OpenAI's `"scale"` (the page gives no
per-token price) and `"batch"` (not a value a response reports);
Anthropic's `"priority"` (the page gives no per-token price) and
`"batch"`.

## The prices

The built-in table is
[`packages/server/src/modules/pricing/prices.json`](../packages/server/src/modules/pricing/prices.json).
Its `tableDate` is **2026-12-14**. Every entry names its source and the
date it was checked there. Only the providers' own pricing pages count:

- OpenAI: <https://developers.openai.com/api/docs/pricing>
- Anthropic: <https://platform.claude.com/docs/en/about-claude/pricing>

The table holds the standard-tier price of every chat and text model on
those pages, legacy models still listed included (`gpt-4o` and
`gpt-4o-mini`, which the examples use), with both cache-write prices and
the [tiers](#service-tiers-and-speed) above. Left out:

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

Next to an estimate, the span panel names the tier or speed it was
priced at, `≈$0.012 · fast`, and under it the cache writes by lifetime
that the span reports, `writes: 600 × 5m, 400 × 1h`. A standard tier,
and a split that does not add up to the writes (which the estimate then
does not use), show nothing.

When an LLM span reports token counts and gets no estimate, the server
says why in the span's `costNote`, for example `"unknown_model"` or
`"tier_unpriced"`, and the span panel shows the reason in place of a
dash: "no list price for the priority tier". Like the estimate, the
note is made once, when the span is stored. The codes are listed in
[INGESTION_API.md](INGESTION_API.md#cost-notes).

A trace's total leaves out the LLM calls that have no cost, so its
summary counts them: `llmSpanCount`, `unpricedLlmSpanCount` and the most
common reason, `unpricedCostNote`. The viewer shows the count next to
the trace's cost, `≈$0.55 · 3 of 27 LLM calls unpriced` in its header
and `· 3 unpriced` in the trace list, with the reason on hover, and
nothing when every call that ran is priced. A replay's served and
blocked steps made no call, so they are not counted.

In the span tree, each of those calls has a small `no # Estimated costs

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
`gen_ai.usage.cache_creation.input_tokens`; absent means 0. Over OTLP, a
few other names for them are read too
([INGESTION_API.md](INGESTION_API.md#other-names-over-otlp)).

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
  prices for (see below);
- the call was served on a service tier or at a speed the table has no
  prices for (see [tiers](#service-tiers-and-speed)).

**Cache writes** have two prices: Anthropic's 5-minute and 1-hour writes,
OpenAI's 30-minute and 12-hour writes. When a span says how its writes
split, each part pays its own price. That needs both attributes of one
provider's pair, each a whole number of tokens, adding up exactly to
`gen_ai.usage.cache_creation.input_tokens`:

| Provider | Shorter-lived writes | Longest-lived writes |
| --- | --- | --- |
| Anthropic | `anthropic.usage.cache_creation.ephemeral_5m_input_tokens` | `anthropic.usage.cache_creation.ephemeral_1h_input_tokens` |
| OpenAI | `openai.usage.cache_creation.ttl_30m_input_tokens` | `openai.usage.cache_creation.ttl_12h_input_tokens` |

Otherwise (no split, one half of it, parts that do not add up, or both
providers' pairs at once) every write is priced at the longest-lived
write, so the estimate may be above the real cost, never below. The
AgentTrace SDKs record the split whenever the provider reports it
([INGESTION_API.md](INGESTION_API.md#reserved-attributes)).

OpenAI models before GPT-5.6 have no cache-write charge (the
[prompt-caching guide](https://developers.openai.com/api/docs/guides/prompt-caching):
GPT-5.5, GPT-5.5 Pro and earlier models), so their entries list the input
price as the write price, on every tier and in long context. The
specialized `gpt-5.5-cyber-preview` and `gpt-rosalind-*` models, whose page
rows list no write price and which the guide does not name, have none:
their cache writes get no estimate.

**Long-context tiers.** Some models charge more for a long prompt, and the
whole request pays the higher prices. The threshold counts every prompt
token, cache reads and writes included:

- Claude Haiku 5.5: prompts over 100,000 tokens.
- OpenAI models with a long-context price: prompts over 272,000 tokens.
  Where the pricing page shows no long-context price, such prompts get no
  estimate.
- Claude Sonnet 4 and Sonnet 4.5: the pricing page gives no prices above
  their 200,000-token context window, so longer prompts get no estimate.

### Service tiers and speed

The span's `agenttrace.llm.service_tier` (the tier the provider says
served the call) and `agenttrace.llm.speed` (Anthropic's speed mode) pick
the prices:

- **Standard**: the tier is absent, `"default"` or `"standard"`, and the
  speed is absent or `"standard"`. Priced as above.
- **Any other tier, or the speed `"fast"`**: priced only from that tier's
  prices in the table, never from the standard ones. A tier the table has
  no prices for for that model, an unknown tier and an unknown speed all
  get no estimate. Values are compared as sent: `"Priority"` is not
  `"priority"`.
- A speed of `"fast"` on a tier other than standard gets no estimate: no
  pricing page gives that combination.

A tier has its own long-context prices where the page gives them, with the
same threshold. Where it does not (the page shows `-`), a prompt over the
threshold gets no estimate; below it, the tier's prices apply.

The built-in tiers:

| Provider | Tier | Prices from |
| --- | --- | --- |
| OpenAI | `"priority"`, `"fast"` | The Fast table. Priority processing was renamed Fast mode on 2026-07-30; GPT-5.6 and earlier models still report `"priority"` |
| OpenAI | `"ultrafast"` | The Ultrafast table |
| OpenAI | `"flex"` | The Batch/Flex tables, for the models the page lists as supporting Flex. GPT-6.3 Astra, GPT-6.2 Astra and GPT-6.2 Sol do not support it |
| Anthropic | speed `"fast"` | The fast-mode table: Claude Fable 5.2, Mythos 5.2, Opus 5.5 and Opus 5. The page says caching multipliers apply on top of fast-mode prices and that fast-mode prices apply across the full context window, so the cache prices are the fast input price times the model's cache multipliers, and there is no long-context price. Each entry's `note` gives the multipliers |

Not priced, so no estimate: OpenAI's `"scale"` (the page gives no
per-token price) and `"batch"` (not a value a response reports);
Anthropic's `"priority"` (the page gives no per-token price) and
`"batch"`.

## The prices

The built-in table is
[`packages/server/src/modules/pricing/prices.json`](../packages/server/src/modules/pricing/prices.json).
Its `tableDate` is **2026-12-14**. Every entry names its source and the
date it was checked there. Only the providers' own pricing pages count:

- OpenAI: <https://developers.openai.com/api/docs/pricing>
- Anthropic: <https://platform.claude.com/docs/en/about-claude/pricing>

The table holds the standard-tier price of every chat and text model on
those pages, legacy models still listed included (`gpt-4o` and
`gpt-4o-mini`, which the examples use), with both cache-write prices and
the [tiers](#service-tiers-and-speed) above. Left out:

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

Next to an estimate, the span panel names the tier or speed it was
priced at, `≈$0.012 · fast`, and under it the cache writes by lifetime
that the span reports, `writes: 600 × 5m, 400 × 1h`. A standard tier,
and a split that does not add up to the writes (which the estimate then
does not use), show nothing.

When an LLM span reports token counts and gets no estimate, the server
says why in the span's `costNote`, for example `"unknown_model"` or
`"tier_unpriced"`, and the span panel shows the reason in place of a
dash: "no list price for the priority tier". Like the estimate, the
note is made once, when the span is stored. The codes are listed in
[INGESTION_API.md](INGESTION_API.md#cost-notes).

A trace's total leaves out the LLM calls that have no cost, so its
summary counts them: `llmSpanCount`, `unpricedLlmSpanCount` and the most
common reason, `unpricedCostNote`. The viewer shows the count next to
the trace's cost, `≈$0.55 · 3 of 27 LLM calls unpriced` in its header
and `· 3 unpriced` in the trace list, with the reason on hover, and
 marker, with
its reason on hover and in the row's accessible name ("no cost recorded"
for one stored before cost notes or with estimation off). Clicking the
header's count selects the first of them in tree order, opening its
parents.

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
      "cacheWriteShort": 0.1,
      "longContext": {
        "fromInputTokens": 100001,
        "input": 0.4,
        "output": 2,
        "cacheRead": 0.04,
        "cacheWrite": 0.8,
        "cacheWriteShort": 0.5
      }
    },
    {
      "provider": "openai",
      "model": "gpt-6.1-sol",
      "input": 1.6,
      "output": 8,
      "cacheRead": 0.08,
      "cacheWrite": 4,
      "cacheWriteShort": 2,
      "longContext": { "fromInputTokens": 272001, "input": 3.2, "output": 12, "cacheRead": 0.16, "cacheWrite": 8, "cacheWriteShort": 4 },
      "tiers": {
        "priority": { "input": 3.2, "output": 16, "cacheRead": 0.16, "longContext": { "fromInputTokens": 272001 } },
        "flex": { "input": 0.8, "output": 4, "cacheRead": 0.04, "cacheWrite": 2, "cacheWriteShort": 1 }
      }
    }
  ]
}
```

- Prices are USD per million tokens. `input` and `output` are required;
  leave out `cacheRead` or `cacheWrite` when there is no such price, and
  spans that use the cache then get no estimate.
- `cacheWrite` is the longest-lived cache write (Anthropic's 1-hour,
  OpenAI's 12-hour) and `cacheWriteShort` the shorter-lived one
  (Anthropic's 5-minute, OpenAI's 30-minute). `cacheWriteShort` needs
  `cacheWrite` next to it, and is used only for spans that
  [split their writes](#how-it-is-worked-out).
- `longContext` prices prompts of `fromInputTokens` tokens or more.
  Without `input` and `output` in it, such prompts get no estimate.
- `tiers` prices calls on other [service tiers](#service-tiers-and-speed),
  keyed by the tier as the provider reports it in
  `agenttrace.llm.service_tier`, or `"fast"` for Anthropic's fast speed.
  A tier name is lowercase letters, digits, `_` and `-`, 64 characters at
  most; `"default"` and `"standard"` are not allowed, as they are the
  entry's own prices. Each tier takes `input` and `output` (required),
  `cacheRead`, `cacheWrite`, `cacheWriteShort` and `longContext`, checked
  as the entry's are. On an entry with `longContext`, a tier without one
  gets no estimate over the threshold. In the example, a priority call to
  gpt-6.1-sol over 272,000 tokens gets none, and a flex call gets none
  over the threshold either.
- `provider` is lowercase, as spans name it up to the first `.`; any
  provider is allowed.
- `source`, `verifiedOn` (YYYY-MM-DD) and `note` are optional.
- An entry replaces the built-in entry with the same `provider` and
  `model` whole, its `cacheWriteShort` and `tiers` included: list every
  tier you want priced. Other entries are added. Everything else in the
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
keep the costs they report, and the rest have neither a cost nor a
`costNote`. `true`, `1` or unset
turns it on. Any other value stops the server at startup. A prices file
is still checked when estimation is off.

## Existing traces

Estimates are made when spans arrive. Spans stored before this version
are not updated, and there is no backfill: their cost stays as it was
(`null` for most LLM calls), and a cost they have reads as
`"reported"`. Spans stored before cost notes have no `costNote`.

## Limits

An estimate is the list price of the tokens a span reports, not a bill.
It does not know about:

- tiers no pricing page gives a per-token price for (OpenAI's Scale Tier,
  Anthropic's Priority Tier), and the Batch APIs: such calls get no
  estimate, and a batch call that reports no tier is priced at standard
  rates;
- the tier or speed of a call whose span does not say: it is priced as
  standard. The AgentTrace SDKs record what the response reports;
- data-residency and regional pricing (for example OpenAI's regional
  processing uplift, or Anthropic's US-only inference at 1.1×);
- discounts, credits, committed-use or negotiated prices (use
  [your own prices](#your-own-prices));
- exchange rates: everything is in USD;
- charges that are not per token: web search and other built-in tools,
  code execution, storage;
- which cache write was made, when the span does not split its writes
  (estimates then assume the longest-lived one);
- cache use a span does not report: without the cache counts, every
  prompt token is priced as uncached input;
- usage counted another way: an exporter whose input tokens leave out the
  cached ones (Anthropic's API reports them apart) gets an estimate that
  is too low, or none when the cache parts are the larger. The AgentTrace
  SDKs count the whole prompt, and the server corrects the one such
  exporter it knows (see
  [INGESTION_API.md](INGESTION_API.md#other-names-over-otlp)).

## Updating the table

1. Check every price against the two official pages. Leave a model, a
   tier or a price out rather than guess.
   - Cache writes: `cacheWrite` is the longest-lived write (Anthropic's
     "1h Cache Writes" column, OpenAI's "12h write") and `cacheWriteShort`
     the shorter-lived one (Anthropic's "5m Cache Writes", OpenAI's "30m
     write"). Take each from its own column, model by model, in the
     long-context tables too; do not work one out from the other.
   - Tiers: OpenAI's Fast table goes under both `"priority"` and `"fast"`,
     its Ultrafast table under `"ultrafast"`, and its Batch/Flex table
     under `"flex"` only for models the page says support Flex. Each
     tier of a model with long-context prices gets a `longContext` with
     the same `fromInputTokens`; where the page's long-context cell is
     `-`, give only `fromInputTokens`. Anthropic's fast-mode table goes
     under `"fast"`; its cache prices are the only ones worked out, from
     the multipliers the page states, and the entry's `note` says which.
   - Add a tier only when the page gives its per-token prices. Today that
     leaves out OpenAI's Scale Tier and Anthropic's Priority Tier.
2. Edit `prices.json`: set each changed entry's `verifiedOn` and the
   table's `tableDate` to the day you checked.
3. Run the server tests: `npm test -w @agenttrace/server`. They check the
   schema, the sources and the dates.
