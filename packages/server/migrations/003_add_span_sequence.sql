-- Order of span starts within a trace, as the client saw it.
--
-- Clocks give spans millisecond start times, and siblings started in a
-- loop or by Promise.all often share one. The SDK numbers spans per trace
-- as they start, and the query API orders siblings by
-- (started_at, sequence NULLS LAST, span_id), so they come back in the
-- order they ran. NULL means the client did not send one (plain HTTP
-- clients, spans recorded before this migration).
--
-- OpenTelemetry has no equivalent field; an exporter can map it to a span
-- attribute such as agenttrace.sequence.
ALTER TABLE spans
  ADD COLUMN sequence INTEGER NULL
  CONSTRAINT spans_sequence_chk CHECK (sequence >= 0);
