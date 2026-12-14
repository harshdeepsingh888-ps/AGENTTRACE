"""Attribute names the SDK records itself (packages/sdk/src/attributes.ts)."""

TRUNCATED_FIELDS_ATTRIBUTE = "agenttrace.truncated_fields"
#: How many of a span's own attributes were left out, past MAX_SPAN_ATTRIBUTES.
DROPPED_ATTRIBUTES_ATTRIBUTE = "agenttrace.dropped_attributes"
#: A span's own attributes that are exported; later ones are dropped and counted.
#: The server takes 256 keys, and the SDK's own need room.
MAX_SPAN_ATTRIBUTES = 224
#: "set_output" when user code chose the span's output with span.set_output().
OUTPUT_SOURCE_ATTRIBUTE = "agenttrace.output.source"

REPLAY_MODE_ATTRIBUTE = "agenttrace.replay.mode"
REPLAY_SOURCE_SPAN_ATTRIBUTE = "agenttrace.replay.source_span_id"
REPLAY_DIVERGENCE_ATTRIBUTE = "agenttrace.replay.divergence"
#: On the replay's root span only.
REPLAY_SOURCE_TRACE_ATTRIBUTE = "agenttrace.replay.source_trace_id"
REPLAY_FROM_SPAN_ATTRIBUTE = "agenttrace.replay.from_span_id"
