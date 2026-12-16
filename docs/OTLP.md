# OpenTelemetry (OTLP) ingestion

Reincarn8 accepts traces from any OpenTelemetry SDK or collector, over OTLP/HTTP, in protobuf or JSON:
- the OpenTelemetry Python and JavaScript SDKs;
- the Vercel AI SDK's telemetry;
- the OpenTelemetry Collector;
- any other OTLP exporter.

OTLP spans go through the same validation, limits, idempotent storage and locks as [`POST /v1/spans`](INGESTION_API.md). They show in the viewer like SDK traces.

```text
POST /otlp/v1/traces
Authorization: Bearer <Reincarn8 API key>
Content-Type: application/x-protobuf   (or application/json)
```

Both encodings are converted the same way, so a span is stored the same whichever one it arrives in. A body may be compressed with gzip or deflate.

## Configure an exporter

Most exporters read the standard environment variables:

```bash
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4000/otlp/v1/traces
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20<your Reincarn8 API key>
```

- **The endpoint.** `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4000/otlp` works too: exporters add `/v1/traces` to it.
- **The header value.** It is percent-encoded, as the specification says, so the space after `Bearer` is `%20`.
- **The protocol.** `http/protobuf` and `http/json` both work. gRPC is not served, so set this when your exporter's default is `grpc`.

In Python, install `opentelemetry-sdk` and `opentelemetry-exporter-otlp-proto-http`, which sends protobuf:

```python
import os

from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

provider = TracerProvider(resource=Resource.create({"service.name": "my-agent"}))
provider.add_span_processor(
    BatchSpanProcessor(
        OTLPSpanExporter(
            endpoint="http://127.0.0.1:4000/otlp/v1/traces",
            headers={"Authorization": f"Bearer {os.environ['REINCARN8_API_KEY']}"},
        )
    )
)
trace.set_tracer_provider(provider)
```

In JavaScript, `@opentelemetry/exporter-trace-otlp-proto` sends protobuf and `@opentelemetry/exporter-trace-otlp-http` sends JSON. Both work; the `-grpc` exporter does not.

```ts
import { NodeSDK } from "@opentelemetry/sdk-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";

new NodeSDK({
  serviceName: "my-agent",
  traceExporter: new OTLPTraceExporter({
    url: "http://127.0.0.1:4000/otlp/v1/traces",
    headers: { Authorization: `Bearer ${process.env.REINCARN8_API_KEY}` },
  }),
}).start();
```

### Vercel AI SDK telemetry

With an OpenTelemetry SDK started as above, turn on the AI SDK's telemetry per call:

```ts
await generateText({ model, prompt, tools, experimental_telemetry: { isEnabled: true } });
```

Each `ai.generateText` call becomes a trace:
- an agent span;
- an `llm` span for each model call (`doGenerate` / `doStream`);
- a `tool` span for each tool call.

To also replay these runs, use [`reincarn8Middleware` and `traceTools`](AI_SDK.md) instead. OTLP traces cannot be replayed (see below).

## What the server answers

| Case | Status | Body |
| --- | --- | --- |
| Every span stored, or the export had no spans | 200 | `{}` |
| Some spans invalid | 200 | `{"partialSuccess": {"rejectedSpans": "2", "errorMessage": "2 of 5 spans were rejected: span 1 (chat): traceId must be …"}}` |
| The body is not an `ExportTraceServiceRequest`, is not valid protobuf or JSON, cannot be decompressed, or holds more than 1000 spans | 400 | `{"code": 3, "message": "…"}` |
| Missing or wrong API key | 401 | `{"code": 16, "message": "…"}` |
| The body is over `INGEST_MAX_BODY_BYTES` (default 5 MiB, measured after gzip is undone) | 413 | `{"code": 3, "message": "…"}` |
| Content-Type is neither `application/x-protobuf` nor `application/json` (gRPC, for example) | 415 | `{"code": 3, "message": "… OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf or http/json …"}` |

The table shows the JSON bodies. A protobuf request gets the same answer in protobuf, with `Content-Type: application/x-protobuf`: an `ExportTraceServiceResponse` (empty when every span was stored), or a `google.rpc.Status` for an error. The 415 for another Content-Type is in JSON.

A span with more than 256 attributes after conversion is rejected on its own, in `partialSuccess`. OpenTelemetry SDKs keep 128 by default.

A span whose attributes nest arrays and objects more than 128 levels deep is rejected on its own too, by the rule of `POST /v1/spans`. The attributes object counts as a level, so an attribute value (an `arrayValue` or `kvlistValue`) may nest 127 levels. A value nested deeper, even far deeper, rejects only its span; the rest of the export is stored.

Each span is validated on its own:
- An invalid span is rejected alone. The rest of the export is stored.
- A span that repeats an earlier span's ids in the same export is rejected.
- Sending the same spans again (an exporter's retry) is a success that stores nothing twice.

Lower the exporter's batch size if it sends more than 1000 spans at once (`OTEL_BSP_MAX_EXPORT_BATCH_SIZE`; the default is 512).

## How spans are mapped

This follows the mapping in `packages/server/migrations/002_create_tracing_tables.sql`.

| Reincarn8 span | From the OTLP span |
| --- | --- |
| `traceId`, `spanId`, `parentSpanId` | The hex ids, as sent. An empty `parentSpanId` is a root |
| `startTime`, `endTime` | `startTimeUnixNano`, `endTimeUnixNano`, stored to the millisecond |
| `status` | `status.code` 2 (ERROR) → `error`; OK and UNSET → `ok` |
| `error` | The `exception` event: `exception.type`, `exception.message` and `exception.stacktrace`. With no such event, a failed span's `status.message` |
| `kind` | `gen_ai.operation.name`: `chat`, `text_completion` and `generate_content` → `llm`; `execute_tool` → `tool`; `invoke_agent` and `create_agent` → `agent`; `embeddings` → `retrieval`. With no operation name, the AI SDK's `ai.operationId`: `*.doGenerate` and `*.doStream` → `llm`, `ai.toolCall` → `tool`, `*.doEmbed` → `retrieval`, `ai.generateText`, `ai.streamText`, `ai.generateObject` and `ai.streamObject` → `agent`. Anything else → `function` |
| `model` | `gen_ai.request.model`, else `gen_ai.response.model`, else `ai.model.id` |
| `provider` | `gen_ai.provider.name`, else `gen_ai.system`, else `ai.model.provider` |
| `inputTokens`, `outputTokens` | `gen_ai.usage.input_tokens` / `output_tokens`, else the older `prompt_tokens` / `completion_tokens`, else `ai.usage.promptTokens` / `completionTokens`. For OpenLLMetry's Anthropic instrumentation, whose input count leaves the cache parts out, `inputTokens` adds them: see [INGESTION_API.md](INGESTION_API.md#other-names-over-otlp) |
| `input` | Tools: `gen_ai.tool.call.arguments`, else `ai.toolCall.args`. Other spans: `gen_ai.input.messages`, else `ai.prompt.messages`, else `ai.prompt`. JSON text is parsed |
| `output` | Tools: `gen_ai.tool.call.result`, else `ai.toolCall.result`. Other spans: `gen_ai.output.messages`, else `ai.response.object`, `ai.response.text` or `ai.response.toolCalls`. JSON text is parsed |
| `attributes` | Every other span attribute, plus the resource's `service.name`. Other names for the cache counts and the served service tier, such as `gen_ai.usage.cache_write.input_tokens` and `openai.response.service_tier`, are also copied to the names Reincarn8 reads: see [INGESTION_API.md](INGESTION_API.md#other-names-over-otlp) |
| `costUsd` | None: there is no standard attribute. For an `llm` span the server estimates it from the model's list price, counting the cache reads and writes, and the service tier, when present. See [COSTS.md](COSTS.md) |

Attribute values are converted to JSON:
- An `intValue` too large for a JSON number stays a string.
- `bytesValue` stays base64.
- Arrays and key-value lists become arrays and objects.

## Limits and differences from the SDK

- **Not replayable.** OTLP spans have no `sequence`, the start order that replay uses to match calls. `GET /v1/traces/:traceId/cassette` answers `409 not_replayable` for them. To replay runs, record them with `@reincarn8/sdk`.
- **No gRPC.** Only OTLP/HTTP is served. Logs and metrics are not accepted.
- **Some data is dropped:**
  - span events other than `exception`;
  - span links;
  - the OTLP span kind;
  - resource attributes other than `service.name`.
