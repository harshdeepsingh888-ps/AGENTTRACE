-- The project was renamed from AgentTrace to Obsyra, and with it the prefix
-- of the keys it adds to a span: agenttrace.replay.mode is now
-- obsyra.replay.mode, and so on. Spans stored before the rename keep working
-- (replays, diffs, cost notes) because their keys are renamed here.
--
-- Only spans with such a key are written, so running this again changes
-- nothing.

-- Attributes. Should a span have a key under both names, the new one wins:
-- jsonb_object_agg keeps the last value of a repeated key.
UPDATE spans
SET attributes = (
  SELECT jsonb_object_agg(
    CASE WHEN a.key LIKE 'agenttrace.%' THEN 'obsyra.' || substr(a.key, length('agenttrace.') + 1) ELSE a.key END,
    a.value
    ORDER BY a.key LIKE 'agenttrace.%' DESC
  )
  FROM jsonb_each(spans.attributes) AS a
)
WHERE EXISTS (
  SELECT 1 FROM jsonb_object_keys(spans.attributes) AS k(key) WHERE k.key LIKE 'agenttrace.%'
);

-- Inputs and outputs. The SDKs mark an oversized value, a streamed tool
-- input and binary data with these three keys, and a replay looks for them:
-- unrenamed, an oversized input would count as changed and stop it. Edited
-- as text, because a cast to JSONB would reorder the recorded keys (see
-- migration 006). The pattern matches an object key only, never the same
-- words inside a string, where the quotes are escaped.
UPDATE spans
SET
  input = regexp_replace(input::text, '(?<!\\)"agenttrace\.(truncated|input_json|bytes)"(?=\s*:)', '"obsyra.\1"', 'g')::json,
  output = regexp_replace(output::text, '(?<!\\)"agenttrace\.(truncated|input_json|bytes)"(?=\s*:)', '"obsyra.\1"', 'g')::json
WHERE input::text ~ '(?<!\\)"agenttrace\.(truncated|input_json|bytes)"(?=\s*:)'
   OR output::text ~ '(?<!\\)"agenttrace\.(truncated|input_json|bytes)"(?=\s*:)';
