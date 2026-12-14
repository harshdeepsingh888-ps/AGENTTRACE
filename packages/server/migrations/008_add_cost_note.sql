-- Migration 008: why an LLM span has no estimated cost.
--
-- spans.cost_note is set by the server when it stores an LLM span that
-- reports token counts but gets no estimate: a short code such as
-- 'unknown_model' or 'tier_unpriced' (docs/COSTS.md lists them). It is
-- NULL whenever the span has a cost, and for spans stored before this
-- migration: there is no backfill, as there is none for estimates.
--
-- The codes are checked by shape, not listed, so a new reason needs no
-- migration; the server only ever writes the ones it knows.

ALTER TABLE spans
  ADD COLUMN cost_note TEXT NULL
    CONSTRAINT spans_cost_note_chk CHECK (cost_note ~ '^[a-z][a-z_]{0,63}$'),
  ADD CONSTRAINT spans_cost_note_cost_chk
    CHECK (cost_note IS NULL OR cost_usd IS NULL);
