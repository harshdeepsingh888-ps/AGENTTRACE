-- Span payloads keep the text they were sent with.
--
-- JSONB stores a parsed form and gives objects back with their keys
-- reordered (shorter keys first). A replay serves recorded outputs back
-- to the program, and programs build text from them: an agent that puts
-- JSON.stringify(toolResult) into its next prompt sent a different prompt
-- in the replay than it recorded, which the replay reports as a
-- divergence, and before the replay point stops on. JSON keeps the text,
-- key order included.
--
-- Comparing payloads (GET /v1/diff) casts to JSONB, so key order does not
-- count as a change there. Rows stored before this migration keep the
-- order JSONB gave them.

ALTER TABLE spans
  ALTER COLUMN input TYPE json USING input::json,
  ALTER COLUMN output TYPE json USING output::json;
