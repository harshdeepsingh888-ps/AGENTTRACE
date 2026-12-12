-- Trace core: projects, API keys, spans, and per-trace summaries.
--
-- Mapping to OpenTelemetry (span fields and GenAI semantic conventions), so
-- OTLP ingestion can be added later without changing this schema:
--   spans.trace_id        trace_id (16 bytes, 32 lowercase hex chars)
--   spans.span_id         span_id (8 bytes, 16 lowercase hex chars)
--   spans.parent_span_id  parent_span_id
--   spans.name            span name
--   spans.started_at      start_time_unix_nano
--   spans.ended_at        end_time_unix_nano
--   spans.status          status.code: ERROR -> 'error'; OK and UNSET -> 'ok'
--   spans.error           exception event: exception.type -> type,
--                         exception.message -> message,
--                         exception.stacktrace -> stack
--   spans.kind            gen_ai.operation.name: chat / text_completion ->
--                         'llm', execute_tool -> 'tool', invoke_agent /
--                         create_agent -> 'agent', embeddings -> 'retrieval';
--                         anything else -> 'function'
--   spans.model           gen_ai.request.model (gen_ai.response.model when
--                         only the response reports it)
--   spans.provider        gen_ai.provider.name (gen_ai.system before
--                         semantic conventions v1.37)
--   spans.input_tokens    gen_ai.usage.input_tokens
--   spans.output_tokens   gen_ai.usage.output_tokens
--   spans.input           gen_ai.input.messages (or tool call arguments)
--   spans.output          gen_ai.output.messages (or tool call result)
--   spans.cost_usd        no standard attribute
--   spans.attributes      every other span attribute, as a JSON object

CREATE TABLE projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE CHECK (length(name) > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  -- SHA-256 of the full key, hex. The key itself is never stored.
  key_hash TEXT NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  -- The first characters of the key, so listings can tell keys apart.
  key_prefix TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ
);

CREATE INDEX api_keys_project_id_idx ON api_keys (project_id);

CREATE TABLE spans (
  project_id UUID NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  trace_id TEXT NOT NULL CHECK (trace_id ~ '^[0-9a-f]{32}$'),
  span_id TEXT NOT NULL CHECK (span_id ~ '^[0-9a-f]{16}$'),
  -- No foreign key: a child can arrive in an earlier batch than its parent.
  parent_span_id TEXT CHECK (parent_span_id ~ '^[0-9a-f]{16}$'),
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('agent', 'llm', 'tool', 'retrieval', 'function')),
  status TEXT NOT NULL CHECK (status IN ('ok', 'error')),
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ NOT NULL,
  -- SQL NULL means "not recorded"; a JSONB null means "recorded as null".
  -- Same rule as node_results.output.
  input JSONB,
  output JSONB,
  error JSONB,
  model TEXT,
  provider TEXT,
  input_tokens INTEGER CHECK (input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens >= 0),
  cost_usd NUMERIC(14, 8) CHECK (cost_usd >= 0),
  attributes JSONB NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(attributes) = 'object'),
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Also the index for "all spans of one trace".
  PRIMARY KEY (project_id, trace_id, span_id),
  CONSTRAINT spans_time_order_chk CHECK (ended_at >= started_at),
  CONSTRAINT spans_status_error_chk CHECK ((status = 'error') = (error IS NOT NULL))
);

-- One row per trace, recomputed from `spans` on every ingest that touches
-- the trace, so it is correct whatever order spans arrive in.
CREATE TABLE traces (
  project_id UUID NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  trace_id TEXT NOT NULL CHECK (trace_id ~ '^[0-9a-f]{32}$'),
  -- From the root span (no parent); NULL until it arrives. If a trace has
  -- several roots, the earliest one (then lowest span_id) wins.
  name TEXT,
  root_span_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('ok', 'error')),
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ NOT NULL,
  span_count INTEGER NOT NULL CHECK (span_count > 0),
  error_count INTEGER NOT NULL CHECK (error_count >= 0),
  -- Sums over the trace's spans; NULL when no span recorded the value.
  -- BIGINT and wider NUMERIC because sums can outgrow the per-span types.
  input_tokens BIGINT,
  output_tokens BIGINT,
  cost_usd NUMERIC(20, 8),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, trace_id)
);

-- Newest-first listing with keyset pagination on (started_at, trace_id).
CREATE INDEX traces_project_started_idx
  ON traces (project_id, started_at DESC, trace_id DESC);
