# AgentTrace ingestion and query API (v1)

This is the wire contract between AgentTrace SDKs and the server. The
TypeScript SDK (roadmap Phase 2) is built from this document. Anything not
written here is not part of the contract.

- [Conventions](#conventions)
- [Authentication](#authentication)
- [Errors](#errors)
- [POST /v1/spans](#post-v1spans): send spans
- [GET /v1/traces](#get-v1traces): list traces, optionally filtered
- [GET /v1/traces/{traceId}](#get-v1tracestraceid): one trace with its span tree
- [GET /v1/traces/{traceId}/spans/{spanId}](#get-v1tracestraceidspansspanid): one span with its payloads
- [Example](#example)

## Conventions

- Every `/v1` route needs an API key. Data is scoped to the key's project.
  No request can read or write another project's data.
- Request and response bodies are JSON in UTF-8.
- IDs use the OpenTelemetry formats. A **trace ID** is 32 lowercase hex
  characters. A **span ID** is 16 lowercase hex characters. Neither may be
  all zeros.
- Timestamps in responses are UTC ISO-8601 with milliseconds, for example
  `2026-01-15T09:30:00.120Z`.
- Field names are camelCase.
- Every response, API and web UI alike, carries
  `Content-Security-Policy` (same origin only, `frame-ancestors 'none'`),
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and
  `X-Frame-Options: DENY`.

## Authentication

Send the key as a bearer token on every `/v1` request:

```
Authorization: Bearer at_<43 characters>
```

- **Key format:** `at_` followed by 32 random bytes in base64url, 46
  characters in all. The server stores only a SHA-256 hash and the first
  11 characters (for display).
- **Creating a key:** `npm run keys:create -- --project "<name>"`. This
  creates the project if it does not exist yet. The key is printed once and
  cannot be shown again.
- **Failure:** a missing header, a scheme other than `Bearer`, an unknown key
  or a revoked key all get `401 UNAUTHORIZED` with
  `WWW-Authenticate: Bearer realm="agenttrace"`.
  - Unknown and revoked keys get the same message.
  - Authentication runs first, before the body is read and before route
    matching, so an unknown `/v1/...` path without a key is a 401, not a 404.
- **No key needed:** `/health`. The legacy `/runs` API was removed in
  Phase 4; its paths get a JSON `404 NOT_FOUND`.

## Errors

Every error has the same shape:

```json
{ "error": { "code": "VALIDATION_ERROR", "message": "...", "details": [ ... ] } }
```

`details` appears only on per-span validation errors and on a 409 that lists
what is in the way.

| Status | `code` | When |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` | Invalid batch, span, `limit` or `cursor`. Also any body that is not parsed as JSON, for example the wrong `Content-Type` |
| 400 | `MALFORMED_JSON` | Body is not valid JSON |
| 400 | `BAD_REQUEST` | The body could not be read (aborted, or does not match `Content-Length`) |
| 401 | `UNAUTHORIZED` | Missing, malformed, unknown or revoked API key |
| 404 | `NOT_FOUND` | Unknown route, or the trace does not exist in this project |
| 409 | `trace_incomplete`, `not_replayable` | The trace cannot be replayed (yet): see [the cassette](#get-v1tracestraceidcassette) |
| 413 | `PAYLOAD_TOO_LARGE` | Body larger than the ingest limit, measured after decompression |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | `Content-Encoding` other than gzip, deflate or br, or a charset that is not a UTF encoding. Send UTF-8 |
| 500 | `INTERNAL_ERROR` | Server fault. Nothing internal is returned. Safe to retry |

**Retry policy for SDKs:**

- Retry `500`, network errors and timeouts with backoff. Ingestion is
  idempotent, so a retry can never store a span twice.
- Do not retry `400`, `401`, `404`, `413`, `415` or a `409 not_replayable`
  unchanged: they will fail the same way. A `409 trace_incomplete` can
  succeed once the root span arrives.
  - On a `413`, split the batch.
  - On a `400`, drop or fix the spans listed in `details`.

## POST /v1/spans

Stores a batch of spans.

### Request headers

| Header | Value |
| --- | --- |
| `Authorization` | `Bearer <api key>` |
| `Content-Type` | `application/json`, optionally with `; charset=utf-8` |
| `Content-Encoding` | Optional: `gzip`, `deflate` or `br` |

### Size limit

The body may be at most `INGEST_MAX_BODY_BYTES` bytes (server setting).
The default is 5,242,880 bytes (5 MiB).

- The limit applies to the **decompressed** body, so compression cannot be
  used to get around it.
- A larger body gets `413 PAYLOAD_TOO_LARGE`, and nothing is stored.
- The limit applies to this route only.

### Body

```json
{ "spans": [ <span>, ... ] }
```

- **Batch size:** `spans` must be an array of **1 to 1000** spans.
- **All or nothing:** if any span is invalid, the whole batch is rejected
  and nothing is stored.
- **No repeats:** the same (`traceId`, `spanId`) pair may not appear twice in
  one batch.
- **Order and split:** the spans of one trace may arrive in any order,
  spread over any number of batches.
- **Unknown fields** are ignored, both at the top level and inside spans.

### Span fields

"Optional" fields may be omitted. For every optional field **except
`input` and `output`**, `null` means the same as omitting it.

| Field | Type | Required | Rules |
| --- | --- | --- | --- |
| `traceId` | string | yes | 32 lowercase hex characters, not all zeros |
| `spanId` | string | yes | 16 lowercase hex characters, not all zeros |
| `parentSpanId` | string or null | no | 16 lowercase hex characters, not all zeros, not equal to `spanId`. Omit it or send null for a root span. The parent may arrive in a later batch |
| `name` | string | yes | 1 to 1024 characters |
| `kind` | string | yes | `"agent"`, `"llm"`, `"tool"`, `"retrieval"` or `"function"` |
| `status` | string | yes | `"ok"` or `"error"` |
| `startTime` | string | yes | Timestamp, see [Timestamps](#timestamps) |
| `endTime` | string | yes | Timestamp, not earlier than `startTime` |
| `sequence` | integer or null | no | 0 to 2147483647. The span's position among its trace's spans in the order they started, numbered by the client. Spans that start in the same millisecond (a loop, `Promise.all`) are ordered by it. It only breaks ties: `startTime` is compared first. The SDK sets it; plain HTTP clients can leave it out |
| `input` | any JSON | no | What the step received. See [input and output](#input-and-output) |
| `output` | any JSON | no | What the step returned. See [input and output](#input-and-output) |
| `error` | object or null | when `status` is `"error"` | `{ "message": string, "type"?: string, "stack"?: string }`. Required when `status` is `"error"`. Must be omitted or null when `status` is `"ok"`. `message` may be empty. `type` is 1 to 256 characters. Other keys are dropped |
| `model` | string or null | no | 1 to 256 characters, for example `"claude-sonnet-5-5"` |
| `provider` | string or null | no | 1 to 256 characters, for example `"anthropic"` |
| `inputTokens` | integer or null | no | 0 to 2147483647 |
| `outputTokens` | integer or null | no | 0 to 2147483647 |
| `costUsd` | number or null | no | At least 0 and below 1,000,000. Stored with 8 decimal places, so smaller fractions are rounded |
| `attributes` | object or null | no | Any JSON object. Defaults to `{}`. Use it for everything else, ideally with OpenTelemetry attribute names such as `gen_ai.request.temperature` |

Character counts are UTF-16 code units, as JavaScript's `string.length`
counts them.

#### Timestamps

Timestamps are RFC 3339 strings:

- `YYYY-MM-DDTHH:MM:SS`, then optional fractional seconds, then `Z` or an
  offset `±HH:MM`.
- `T` and `Z` must be uppercase.
- An offset is required. A timestamp without one would be ambiguous.

The value must be a real calendar date (`2026-02-30` is rejected), and the
instant in UTC must fall between `1970-01-01T00:00:00.000Z` and
`9999-12-31T23:59:59.999Z`.

Fractional seconds beyond milliseconds are truncated. The server stores
and returns every timestamp as UTC with milliseconds.

#### input and output

These two fields keep apart "not recorded" and "recorded as null":

- **Key absent:** the SDK did not record a value. Responses omit the key
  too.
- **`null`:** the step really received or returned `null`. Responses return
  `null`.
- **Any other JSON value** is stored as sent.

Replay relies on this difference. SDKs must check for the key, not test
whether the value is truthy.

#### Text that cannot be stored

PostgreSQL cannot store the NUL character (U+0000), or a UTF-16 surrogate
without its pair, which truncated model output sometimes contains. A span
is rejected if either appears in a string or object key in any of these
fields:

- `name`, `model`, `provider`
- `error`
- `input`, `output`
- `attributes`

The error's `field` gives the path, for example `input.messages[1].content`.

### Responses

**200 OK.** The batch was stored.

```json
{ "accepted": 3, "duplicates": 0 }
```

| Field | Meaning |
| --- | --- |
| `accepted` | Spans stored by this request |
| `duplicates` | Spans already stored by an earlier request. They are left unchanged: the first write wins |

**Retries are safe.** A span is identified by (project, `traceId`,
`spanId`), so sending the same batch again returns `accepted: 0` and
changes nothing. A span sent again with the same IDs but different content
is **not** updated.

**The write is atomic.** All new spans of the batch, and the summaries of
the traces they belong to, are stored in one transaction. Batches for the
same trace that arrive at the same time are serialized, so trace
summaries never miss a span.

**400 VALIDATION_ERROR.** At least one span is invalid, so nothing was
stored. `details` lists the problems, at most 100 of them; the message
counts all of them.

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Batch rejected, no spans were stored: 2 problem(s) in 2 span(s)",
    "details": [
      { "index": 0, "field": "kind", "message": "must be one of: agent, llm, tool, retrieval, function" },
      { "index": 2, "field": "error", "message": "is required when status is \"error\"" }
    ]
  }
}
```

- `index` is the span's position in `spans`.
- `field` is the field, or a path inside it.
- When the problem is the body itself, the response has a `message` and no
  `details`. For example: the body is not an object with a `spans` array,
  or the array has 0 or more than 1000 entries.

**Other responses:** `401`, `413`, `415` and `500` as in [Errors](#errors).

## GET /v1/traces

Lists the project's traces, newest first, optionally only those with a
given status or name.

### Query parameters

| Parameter | Rules |
| --- | --- |
| `limit` | Integer from 1 to 100. Default 20. Anything else, including a repeated parameter, is `400 VALIDATION_ERROR` |
| `cursor` | The `nextCursor` of the previous page, passed back unchanged. Omitted or empty means the first page. A cursor that does not decode is `400 VALIDATION_ERROR`; the server does not silently start over |
| `status` | `ok` or `error`: only traces with that [status](#trace-summary). Omitted or empty means any status. Anything else, including a repeated parameter, is `400 VALIDATION_ERROR` |
| `q` | Only traces whose `name` contains this text, ignoring case. Surrounding whitespace is ignored; omitted or blank means no filter. `%`, `_` and `\` are matched literally, not as wildcards. At most 200 characters. A repeated `q` or one containing U+0000 is `400 VALIDATION_ERROR` |

**Filters:**

- `status` is the trace's status, which is the root span's. A run that
  recovered from a failed tool call is `ok`, so `status=error` does not
  list it; its `errorCount` still shows the failure.
- A trace whose root span has not arrived has no name yet, so `q` never
  matches it.
- A cursor belongs to the filters of the request that returned it. Send it
  with the same `status` and `q` (an equivalent `q`, differing only in
  surrounding whitespace, is the same); with any other filter it is
  `400 VALIDATION_ERROR`, because its position would skip or repeat
  traces in that list. Change filters by starting again without a cursor.
- Filters are checked while walking the newest-first index, so a filter
  that matches few traces of a large project reads more rows per page.

### Response

**200 OK.**

```json
{ "traces": [ <trace summary>, ... ], "nextCursor": "eyJ2IjoxLCJ0Ijoi..." }
```

- **Order:** `startTime` descending, then `traceId` descending.
- **Pagination** uses keysets, not offsets, so deep pages cost the same as
  the first. The cursor is opaque: do not build or parse it.
- **Last page:** `nextCursor` is `null`. A full last page also has a `null`
  `nextCursor`, so there is never an empty extra page.
- **Pages can shift.** A trace's `startTime` is the earliest start among
  the spans received so far.
  - If a late span starts earlier, the trace moves further down the list.
    A client paging through at that moment can see it twice or miss it.
  - Traces newer than the first page do not appear on later pages.

### Trace summary

Summaries are recomputed from all of the trace's stored spans whenever a
new span arrives, so they do not depend on arrival order.

| Field | Type | Meaning |
| --- | --- | --- |
| `traceId` | string | |
| `name` | string or null | The root span's `name`. `null` until a span without a parent arrives |
| `rootSpanId` | string or null | The root span's ID. If there are several roots, the first in span order wins (see [span nodes](#get-v1tracestraceid)), so it is also the first root of the tree |
| `status` | `"ok"` or `"error"` | The root span's `status`, so an agent that recovered from a failed tool call is `"ok"` and `errorCount` still shows the failure. Until a root arrives, `"error"` if any span received so far has status `"error"` |
| `startTime` | string | Earliest span `startTime` |
| `endTime` | string | Latest span `endTime`. This can be later than the root span's end |
| `durationMs` | integer | `endTime − startTime` |
| `spanCount` | integer | Spans stored |
| `errorCount` | integer | Spans with status `"error"` |
| `inputTokens` | number or null | Sum over the spans. `null` if no span recorded it |
| `outputTokens` | number or null | Sum over the spans. `null` if no span recorded it |
| `costUsd` | number or null | Sum over the spans. `null` if no span recorded it |
| `updatedAt` | string | When a new span last arrived. Retries do not change it |

## GET /v1/traces/{traceId}

Returns one trace with all of its spans, arranged as a tree.

**404 NOT_FOUND** in all of these cases, which all get the same response:

- `traceId` is malformed, which includes uppercase hex;
- the trace does not exist;
- the trace belongs to another project.

The API never confirms that a trace exists outside the caller's project.

### Response

**200 OK.**

```json
{ "trace": <trace summary>, "spans": [ <span node>, ... ], "orphans": [ <span node>, ... ] }
```

| Field | Meaning |
| --- | --- |
| `trace` | The [trace summary](#trace-summary) |
| `spans` | Root spans (no `parentSpanId`), each with its subtree |
| `orphans` | Spans whose parent has not arrived (yet), each with its subtree. Spans are never dropped: once the parent arrives, they move into the tree |

**Span nodes:**

- A span node has every [span field](#span-fields) as stored. Optional
  fields come back as `null` when not set, except `input` and `output`,
  which are omitted when not recorded.
- It also has these fields:
  - `durationMs` (integer): `endTime − startTime`.
  - `children` (array of span nodes).
- Children, roots and orphans are each sorted by `startTime`, then
  `sequence` (spans without one come after those with one), then
  `spanId`.
- If a client sends parent links that form a cycle, the cycle is cut at
  its earliest span, which is listed under `orphans`.

**Size:** v1 returns the whole trace in one response, with no pagination
of spans inside a trace. Add `?payloads=false` for a response without
the prompts and responses, and fetch those one span at a time.

### payloads=false

| Parameter | Rules |
| --- | --- |
| `payloads` | `true` (the default) or `false`. Anything else, including an empty or repeated value, is `400 VALIDATION_ERROR` |

With `payloads=false`, the response has the same shape, summary, tree and
order, but every span node:

- leaves out `input`, `output` and `attributes`;
- keeps every other field, `error` included, so failures can be shown;
- adds these fields:

| Field | Type | Meaning |
| --- | --- | --- |
| `hasInput` | boolean | `input` was recorded (possibly as `null`) |
| `hasOutput` | boolean | `output` was recorded (possibly as `null`) |
| `payloadBytes` | integer | Approximate size in bytes of the left-out `input`, `output` and `attributes` as JSON text. A hint, for example to warn before loading a huge payload; not an exact length |

The 404 rules are the same as without the parameter.

## GET /v1/traces/{traceId}/spans/{spanId}

Returns one span with every stored field, `input`, `output`, `error` and
`attributes` included. A viewer that loaded the trace with
`payloads=false` uses it for the span the user opens.

**404 NOT_FOUND** in all of these cases, which all get the same response:

- `traceId` or `spanId` is malformed, which includes uppercase hex;
- the trace has no span with that ID, even if another trace does;
- the span belongs to another project.

### Response

**200 OK.**

```json
{ "span": <span> }
```

The span has every [span field](#span-fields) as stored, plus
`durationMs`, with the same rules as a [span node](#get-v1tracestraceid):
`input` and `output` are omitted when not recorded. It has no
`children`.

## GET /v1/traces/{traceId}/cassette

The whole trace in the form the SDK replays from (`at.replay`, see
[REPLAY.md](REPLAY.md)): every span with its payloads, in the order the spans
started. 404 in the same cases as [the trace](#get-v1tracestraceid).

### Response

**200 OK.**

```json
{
  "format": "agenttrace.cassette",
  "version": 1,
  "exportedAt": "2026-06-01T12:00:00.000Z",
  "trace": {
    "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
    "name": "weather-agent",
    "status": "ok",
    "startedAt": "2026-06-01T11:59:58.000Z",
    "endedAt": "2026-06-01T11:59:59.250Z",
    "durationMs": 1250,
    "spanCount": 5
  },
  "spans": [
    {
      "spanId": "00f067aa0ba902b7",
      "parentSpanId": null,
      "name": "weather-agent",
      "kind": "agent",
      "sequence": 0,
      "startTime": "2026-06-01T11:59:58.000Z",
      "endTime": "2026-06-01T11:59:59.250Z",
      "status": "ok",
      "input": { "question": "Do I need an umbrella in Oslo today?" },
      "output": { "answer": "..." },
      "attributes": {},
      "model": null,
      "provider": null,
      "usage": { "inputTokens": null, "outputTokens": null, "costUsd": null }
    }
  ]
}
```

- `spans` are ordered by `sequence`.
- `input` and `output` are omitted when not recorded, and `null` when
  recorded as null. `error` is present exactly when `status` is `error`.
- The cassette is read in one snapshot, with the same query as
  `GET /v1/traces/{traceId}`. Its size is bounded by what ingestion
  accepted; there is no separate limit.

**409** when the trace cannot be replayed:

| `code` | When |
| --- | --- |
| `trace_incomplete` | The root span has not arrived yet. Try again later |
| `not_replayable` | Some span has no `sequence` (sent by another client, or stored before sequences existed). `details` lists up to 20 of them as `{ "spanId": ... }` |

## Example

The repository has a 3-span trace in
[`examples/trace.json`](../examples/trace.json): an agent span, its LLM
call, and a tool call made from that LLM call, which timed out.

```bash
curl -s -X POST http://localhost:4000/v1/spans \
  -H "Authorization: Bearer $AGENTTRACE_API_KEY" \
  -H "Content-Type: application/json" \
  --data-binary @examples/trace.json
```

```json
{"accepted":3,"duplicates":0}
```

Running the same command again returns `{"accepted":0,"duplicates":3}`.

```bash
curl -s http://localhost:4000/v1/traces/4bf92f3577b34da6a3ce929d0e0e4736 \
  -H "Authorization: Bearer $AGENTTRACE_API_KEY"
```

```json
{
  "trace": {
    "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
    "name": "weather-agent",
    "rootSpanId": "00f067aa0ba902b7",
    "status": "ok",
    "startTime": "2026-01-15T09:30:00.000Z",
    "endTime": "2026-01-15T09:30:07.250Z",
    "durationMs": 7250,
    "spanCount": 3,
    "errorCount": 1,
    "inputTokens": 412,
    "outputTokens": 38,
    "costUsd": 0.001806,
    "updatedAt": "2026-12-12T10:28:06.753Z"
  },
  "spans": [
    {
      "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
      "spanId": "00f067aa0ba902b7",
      "parentSpanId": null,
      "name": "weather-agent",
      "kind": "agent",
      "status": "ok",
      "startTime": "2026-01-15T09:30:00.000Z",
      "endTime": "2026-01-15T09:30:07.250Z",
      "sequence": 0,
      "error": null,
      "model": null,
      "provider": null,
      "inputTokens": null,
      "outputTokens": null,
      "costUsd": null,
      "attributes": {},
      "input": { "question": "Do I need an umbrella in Oslo today?" },
      "output": { "answer": "I couldn't reach the weather service, so I can't say for sure." },
      "durationMs": 7250,
      "children": [
        {
          "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
          "spanId": "00f067aa0ba902b8",
          "parentSpanId": "00f067aa0ba902b7",
          "name": "chat",
          "kind": "llm",
          "status": "ok",
          "startTime": "2026-01-15T09:30:00.120Z",
          "endTime": "2026-01-15T09:30:07.100Z",
          "sequence": 1,
          "error": null,
          "model": "claude-sonnet-5-5",
          "provider": "anthropic",
          "inputTokens": 412,
          "outputTokens": 38,
          "costUsd": 0.001806,
          "attributes": { "gen_ai.request.temperature": 0.2 },
          "input": [{ "role": "user", "content": "Do I need an umbrella in Oslo today?" }],
          "output": [
            { "role": "assistant", "content": "I couldn't reach the weather service, so I can't say for sure." }
          ],
          "durationMs": 6980,
          "children": [
            {
              "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
              "spanId": "00f067aa0ba902b9",
              "parentSpanId": "00f067aa0ba902b8",
              "name": "get_weather",
              "kind": "tool",
              "status": "error",
              "startTime": "2026-01-15T09:30:01.000Z",
              "endTime": "2026-01-15T09:30:06.000Z",
              "sequence": 2,
              "error": { "type": "TimeoutError", "message": "weather API timed out after 5000 ms" },
              "model": null,
              "provider": null,
              "inputTokens": null,
              "outputTokens": null,
              "costUsd": null,
              "attributes": {},
              "input": { "city": "Oslo" },
              "durationMs": 5000,
              "children": []
            }
          ]
        }
      ]
    }
  ],
  "orphans": []
}
```

The tool span has no `output` key because none was recorded. If the tool
had returned `null`, the span would have `"output": null`.
