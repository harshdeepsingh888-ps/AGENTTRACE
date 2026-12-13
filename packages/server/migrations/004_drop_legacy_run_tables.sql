-- Retires the legacy DAG executor (roadmap Phase 4): replay from any step
-- now works on recorded traces, so the runs API and its tables are gone.
-- node_results references runs, so it goes first. IF EXISTS keeps this
-- safe on a database where someone already dropped them by hand.
DROP TABLE IF EXISTS node_results;
DROP TABLE IF EXISTS runs;
