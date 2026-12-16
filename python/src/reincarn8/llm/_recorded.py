"""A recorded LLM call, as replay serves it (packages/sdk/src/llm/replay.ts)."""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

RESPONSE_ID_ATTRIBUTE = "gen_ai.response.id"
FINISH_REASONS_ATTRIBUTE = "gen_ai.response.finish_reasons"


@dataclass
class RecordedLlmCall:
    span_id: str
    output: Any
    model: str | None
    start_time: str
    attributes: dict[str, Any] = field(default_factory=dict)
    input_tokens: int | None = None
    output_tokens: int | None = None


def recorded_id(call: RecordedLlmCall, prefix: str) -> str:
    value = call.attributes.get(RESPONSE_ID_ATTRIBUTE)
    return value if isinstance(value, str) else f"{prefix}{call.span_id}"


def recorded_finish_reasons(call: RecordedLlmCall) -> list[str]:
    reasons = call.attributes.get(FINISH_REASONS_ATTRIBUTE)
    return [reason for reason in reasons if isinstance(reason, str)] if isinstance(reasons, list) else []


def recorded_model(call: RecordedLlmCall, params: dict[str, Any] | None) -> str:
    requested = (params or {}).get("model")
    if call.model is not None:
        return call.model
    return requested if isinstance(requested, str) else "unknown"


def created_seconds(call: RecordedLlmCall) -> int:
    try:
        moment = datetime.fromisoformat(call.start_time.replace("Z", "+00:00"))
    except (ValueError, AttributeError):
        return 0
    return math.floor(moment.timestamp())


def recorded_number(call: RecordedLlmCall, key: str) -> int | float | None:
    value = call.attributes.get(key)
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def recorded_string(call: RecordedLlmCall, key: str) -> str | None:
    value = call.attributes.get(key)
    return value if isinstance(value, str) else None
