/** Attribute listing the payload fields replaced by a truncation marker. */
export const TRUNCATED_FIELDS_ATTRIBUTE = "agenttrace.truncated_fields";
/** How many of a span's own attributes were left out, past MAX_SPAN_ATTRIBUTES. */
export const DROPPED_ATTRIBUTES_ATTRIBUTE = "agenttrace.dropped_attributes";
/**
 * A span's own attributes that are exported; later ones are dropped and
 * counted. The server takes 256 keys, and the SDK's own need room.
 */
export const MAX_SPAN_ATTRIBUTES = 224;
/**
 * "set_output" when user code chose the span's output with
 * span.setOutput() rather than the function's return value. Replay cannot
 * serve such a span: the value the caller received was not recorded.
 */
export const OUTPUT_SOURCE_ATTRIBUTE = "agenttrace.output.source";

/** Attributes the SDK puts on the spans of a replay. */
export const REPLAY_MODE_ATTRIBUTE = "agenttrace.replay.mode";
export const REPLAY_SOURCE_SPAN_ATTRIBUTE = "agenttrace.replay.source_span_id";
export const REPLAY_DIVERGENCE_ATTRIBUTE = "agenttrace.replay.divergence";
/** On the replay's root span only. */
export const REPLAY_SOURCE_TRACE_ATTRIBUTE = "agenttrace.replay.source_trace_id";
export const REPLAY_FROM_SPAN_ATTRIBUTE = "agenttrace.replay.from_span_id";
