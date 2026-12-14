-- Where a cost came from (docs/COSTS.md).
--
-- spans.cost_source is 'reported' when the client sent costUsd, and
-- 'estimated' when the server worked the cost out at ingest from its price
-- table, for an LLM span that reported none. traces.cost_source is
-- 'estimated' when any of the trace's span costs is, else 'reported' when
-- any span has a cost. NULL: no cost.
--
-- Rows stored before this migration keep NULL. Every cost they hold was
-- reported (the server did not estimate before), and the API reads a NULL
-- source next to a cost as 'reported'. Nothing is backfilled: old LLM spans
-- without a cost stay without one, and the tables are not rewritten.

ALTER TABLE spans
  ADD COLUMN cost_source TEXT NULL
    CONSTRAINT spans_cost_source_chk CHECK (cost_source IN ('reported', 'estimated')),
  ADD CONSTRAINT spans_cost_source_cost_chk
    CHECK (cost_source IS NULL OR cost_usd IS NOT NULL);

ALTER TABLE traces
  ADD COLUMN cost_source TEXT NULL
    CONSTRAINT traces_cost_source_chk CHECK (cost_source IN ('reported', 'estimated'));
