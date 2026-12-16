-- The project is now called Reincarn8. Migration 009 renamed the keys it
-- adds to a span from agenttrace.* to obsyra.*; this renames them once more,
-- so obsyra.replay.mode is now reincarn8.replay.mode, and so on. A database
-- from before either rename gets both, in order. Spans stored earlier keep
-- working (replays, diffs, cost notes).
--
-- Only spans with such a key are written, so running this again changes
-- nothing.

-- Attributes. Should a span have a key under both names, the new one wins:
-- jsonb_object_agg keeps the last value of a repeated key.
UPDATE spans
SET attributes = (
  SELECT jsonb_object_agg(
    CASE WHEN a.key LIKE 'obsyra.%' THEN 'reincarn8.' || substr(a.key, length('obsyra.') + 1) ELSE a.key END,
    a.value
    ORDER BY a.key LIKE 'obsyra.%' DESC
  )
  FROM jsonb_each(spans.attributes) AS a
)
WHERE EXISTS (
  SELECT 1 FROM jsonb_object_keys(spans.attributes) AS k(key) WHERE k.key LIKE 'obsyra.%'
);

-- Inputs and outputs: the same three markers as in migration 009, edited as
-- text for the same reason (a cast to JSONB would reorder the recorded
-- keys). The pattern matches an object key only, never the same words inside
-- a string, where the quotes are escaped.
UPDATE spans
SET
  input = regexp_replace(input::text, '(?<!\\)"obsyra\.(truncated|input_json|bytes)"(?=\s*:)', '"reincarn8.\1"', 'g')::json,
  output = regexp_replace(output::text, '(?<!\\)"obsyra\.(truncated|input_json|bytes)"(?=\s*:)', '"reincarn8.\1"', 'g')::json
WHERE input::text ~ '(?<!\\)"obsyra\.(truncated|input_json|bytes)"(?=\s*:)'
   OR output::text ~ '(?<!\\)"obsyra\.(truncated|input_json|bytes)"(?=\s*:)';
