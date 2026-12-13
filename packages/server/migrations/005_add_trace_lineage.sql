-- Lineage of replayed traces.
--
-- The SDK's at.replay records a new trace whose root span carries the
-- attributes agenttrace.replay.source_trace_id (the trace it replays) and
-- agenttrace.replay.from_span_id (the span it replays from). The trace
-- summary keeps both, copied from the ROOT span by the same upsert that
-- recomputes the summary, so GET /v1/traces?replayOf= can list a trace's
-- replays and GET /v1/diff can tell a replay from an unrelated trace.
--
-- Values that are not ids (not 32 / 16 lowercase hex characters) are
-- ignored here, and the pair only counts when both are ids; the span is
-- still stored with them in its attributes. NULL: not a replay.

ALTER TABLE traces
  ADD COLUMN source_trace_id TEXT NULL
    CONSTRAINT traces_source_trace_id_chk CHECK (source_trace_id ~ '^[0-9a-f]{32}$'),
  ADD COLUMN replayed_from_span_id TEXT NULL
    CONSTRAINT traces_replayed_from_span_id_chk CHECK (replayed_from_span_id ~ '^[0-9a-f]{16}$'),
  ADD CONSTRAINT traces_lineage_pair_chk
    CHECK ((source_trace_id IS NULL) = (replayed_from_span_id IS NULL));

-- A trace's replays, newest first, with the same keyset order as
-- traces_project_started_idx. Partial: most traces are not replays.
CREATE INDEX traces_project_source_idx
  ON traces (project_id, source_trace_id, started_at DESC, trace_id DESC)
  WHERE source_trace_id IS NOT NULL;

-- Traces stored before this migration, from their root span's attributes.
UPDATE traces AS t
SET source_trace_id = s.attributes->>'agenttrace.replay.source_trace_id',
    replayed_from_span_id = s.attributes->>'agenttrace.replay.from_span_id'
FROM spans AS s
WHERE s.project_id = t.project_id
  AND s.trace_id = t.trace_id
  AND s.span_id = t.root_span_id
  AND s.attributes->>'agenttrace.replay.source_trace_id' ~ '^[0-9a-f]{32}$'
  AND s.attributes->>'agenttrace.replay.from_span_id' ~ '^[0-9a-f]{16}$';
