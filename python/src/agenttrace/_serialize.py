"""Turns arbitrary Python values into JSON the AgentTrace server stores as is.

A port of packages/sdk/src/serialize.ts. Lengths are measured as the server
and the TypeScript SDK measure them, in UTF-16 code units, so a value cut or
truncated here is cut at the same place, and hashes the same, as in
TypeScript.
"""

from __future__ import annotations

import dataclasses
import datetime as _dt
import enum
import hashlib
import math
import re
import traceback
import uuid
from collections.abc import Mapping
from decimal import Decimal
from pathlib import PurePath
from types import BuiltinFunctionType, FunctionType, MethodType, ModuleType
from typing import Any, NamedTuple

from ._json import (
    MAX_SAFE_INTEGER,
    canonical_sha256,
    combine_surrogates,
    dumps,
    js_number,
    js_quote,
    utf8_length,
    utf16_length,
)

MAX_INT4 = 2_147_483_647
MAX_COST_USD = 999_999.99999999
MAX_NAME_LENGTH = 1024
MAX_LABEL_LENGTH = 256
MAX_ERROR_TEXT_LENGTH = 32 * 1024
MAX_DEPTH = 64

TRUNCATED_KEY = "agenttrace.truncated"
TRUNCATED_SHA256_KEY = "sha256"
TRUNCATED_HASH_LIMIT_FACTOR = 8

REPLACEMENT_CHARACTER = "�"
ELLIPSIS = "…"

_UNSTORABLE = re.compile("[\x00\ud800-\udfff]")
_ARRAY_INDEX = re.compile(r"^(?:0|[1-9][0-9]*)$")


class _Undefined:
    """A value with no JSON form (a function), as JavaScript's undefined."""

    def __repr__(self) -> str:
        return "UNDEFINED"


UNDEFINED: Any = _Undefined()


def sanitize_text(text: str) -> str:
    """Replaces NUL characters and lone surrogates with U+FFFD."""
    if _UNSTORABLE.search(text) is None:
        return text
    return _UNSTORABLE.sub(REPLACEMENT_CHARACTER, combine_surrogates(text))


def _cut_utf16(text: str, end: int) -> str:
    """The first `end` UTF-16 code units of text, never splitting a surrogate pair."""
    if text.isascii():
        return text[:end]
    units = text.encode("utf-16-le", "surrogatepass")
    count = len(units) // 2
    if 0 < end < count:
        unit = int.from_bytes(units[2 * end - 2 : 2 * end], "little")
        if 0xD800 <= unit <= 0xDBFF:
            end -= 1
    return units[: 2 * end].decode("utf-16-le", "surrogatepass")


def clamp_text(text: str, max_length: int) -> str:
    """Sanitized text of at most max_length UTF-16 code units, ending with "…" if cut."""
    clean = sanitize_text(text)
    if utf16_length(clean) <= max_length:
        return clean
    return _cut_utf16(clean, max_length - len(ELLIPSIS)) + ELLIPSIS


def clamp_label(value: Any, max_length: int = MAX_LABEL_LENGTH) -> str | None:
    if not isinstance(value, str) or value == "":
        return None
    return clamp_text(value, max_length)


def _finite_number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        number = float(value)
    except OverflowError:
        return None
    return number if math.isfinite(number) else None


def clamp_token_count(value: Any) -> int | None:
    number = _finite_number(value)
    if number is None:
        return None
    # Math.round: halves go up.
    return min(MAX_INT4, max(0, math.floor(number + 0.5)))


def clamp_cost_usd(value: Any) -> float | int | None:
    number = _finite_number(value)
    if number is None:
        return None
    if isinstance(value, int) and 0 <= value <= MAX_COST_USD:
        return value
    return min(MAX_COST_USD, max(0.0, number))


def safe_string(value: Any) -> str:
    """str(value) that cannot raise."""
    try:
        return str(value)
    except Exception:
        try:
            return object.__repr__(value)
        except Exception:
            return "<unprintable>"


def safe_getattr(target: Any, name: str) -> Any:
    try:
        return getattr(target, name)
    except Exception:
        return UNDEFINED


class _State:
    __slots__ = ("ancestors", "budget", "exceeded", "min_bytes")

    def __init__(self, budget: int) -> None:
        self.budget = budget
        self.min_bytes = 0
        self.exceeded = False
        self.ancestors: list[int] = []

    def add(self, count: int) -> None:
        self.min_bytes += count
        if self.min_bytes > self.budget:
            self.exceeded = True


def _convert_string(text: str, state: _State) -> str:
    room = max(0, state.budget - state.min_bytes) + 1
    length = utf16_length(text)
    state.add(length + 2)
    kept = _cut_utf16(text, room) if length > room else text
    return sanitize_text(kept)


def _binary_marker(data: bytes | bytearray | memoryview) -> str:
    """Length and SHA-256 of the bytes, as the TypeScript SDK writes them.

    Recordings from before the hash hold "[Binary N bytes]": see legacy_binary_value.
    """
    raw = data.tobytes() if isinstance(data, memoryview) else data
    return f"[Binary {len(raw)} bytes sha256:{hashlib.sha256(raw).hexdigest()}]"


_HASHED_BINARY = re.compile(r"\[Binary (\d+) bytes sha256:[0-9a-f]{64}\]")


def legacy_binary_value(value: Any) -> Any:
    """The value as a recording from before binary hashes holds it, or UNDEFINED if it has no binary marker.

    Every "[Binary N bytes sha256:...]" is cut back to "[Binary N bytes]". Replay compares a live
    input this way too, so an old recording still matches, binaries by length only.
    """
    changed = False

    def visit(item: Any) -> Any:
        nonlocal changed
        if isinstance(item, str):
            match = _HASHED_BINARY.fullmatch(item)
            if match is None:
                return item
            changed = True
            return f"[Binary {match.group(1)} bytes]"
        if isinstance(item, list):
            return [visit(child) for child in item]
        if isinstance(item, dict):
            return {key: visit(child) for key, child in item.items()}
        return item

    result = visit(value)
    return result if changed else UNDEFINED


def _convert_key(key: Any) -> str:
    return sanitize_text(key if isinstance(key, str) else safe_string(key))


def _js_property_order(result: dict[str, Any]) -> dict[str, Any]:
    """Integer-like keys first, ascending, as a JavaScript object orders them."""
    indexes = [key for key in result if _ARRAY_INDEX.match(key) and int(key) < 2**32 - 1]
    if not indexes:
        return result
    ordered = {key: result[key] for key in sorted(indexes, key=int)}
    for key, value in result.items():
        if key not in ordered:
            ordered[key] = value
    return ordered


def _convert_entries(entries: Any, state: _State, depth: int) -> dict[str, Any]:
    result: dict[str, Any] = {}
    state.add(2)
    for raw_key, raw_value in entries:
        if state.exceeded:
            break
        value = _convert(raw_value, state, depth + 1)
        if value is not UNDEFINED:
            key = _convert_key(raw_key)
            state.add(utf16_length(key) + 4)
            result[key] = value
    return _js_property_order(result)


def _convert_list(items: Any, state: _State, depth: int) -> list[Any]:
    result: list[Any] = []
    state.add(2)
    for item in items:
        if state.exceeded:
            break
        value = _convert(item, state, depth + 1)
        result.append(None if value is UNDEFINED else value)
        state.add(1)
    return result


def _iso_time(value: _dt.datetime) -> str:
    """Date.prototype.toISOString: UTC, milliseconds, Z. A naive time is local time."""
    moment = value.astimezone(_dt.timezone.utc)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"


def _mapping_entries(value: Mapping[Any, Any]) -> Any:
    for key in list(value.keys()):
        try:
            item = value[key]
        except Exception:
            item = UNDEFINED
        yield key, item


def _attribute_entries(value: Any) -> Any:
    for key, item in list(vars(value).items()):
        if isinstance(key, str) and not key.startswith("_"):
            yield key, item


def _convert_object(value: Any, state: _State, depth: int) -> Any:
    if id(value) in state.ancestors:
        return _convert_string("[Circular]", state)
    if depth >= MAX_DEPTH:
        return _convert_string("[Too deep]", state)

    if isinstance(value, (bytes, bytearray, memoryview)):
        return _convert_string(_binary_marker(value), state)
    if isinstance(value, _dt.datetime):
        return _convert_string(_iso_time(value), state)
    if isinstance(value, (_dt.date, _dt.time)):
        return _convert_string(value.isoformat(), state)
    if isinstance(value, BaseException):
        return _convert_entries(
            [("name", type(value).__name__), ("message", safe_string(value))], state, depth
        )
    if isinstance(value, enum.Enum):
        return _convert(value.value, state, depth)
    if isinstance(value, (Decimal, uuid.UUID, PurePath)):
        return _convert_string(str(value), state)

    state.ancestors.append(id(value))
    try:
        if isinstance(value, (list, tuple)):
            return _convert_list(value, state, depth)
        if isinstance(value, Mapping):
            return _convert_entries(_mapping_entries(value), state, depth)
        if isinstance(value, (set, frozenset)):
            return _convert_list(value, state, depth)
        # Pydantic models (openai and anthropic responses): their JSON form.
        model_dump = safe_getattr(value, "model_dump")
        if callable(model_dump) and not isinstance(value, type):
            return _convert(model_dump(mode="json"), state, depth + 1)
        if dataclasses.is_dataclass(value) and not isinstance(value, type):
            fields = [(field.name, getattr(value, field.name)) for field in dataclasses.fields(value)]
            return _convert_entries(fields, state, depth)
        if hasattr(value, "__dict__") and not isinstance(value, type):
            return _convert_entries(_attribute_entries(value), state, depth)
        return _convert_string(safe_string(value), state)
    finally:
        state.ancestors.pop()


def _convert(value: Any, state: _State, depth: int) -> Any:
    if state.exceeded:
        return None
    if isinstance(value, str):
        return _convert_string(value, state)
    if value is None:
        state.add(4)
        return None
    if value is True or value is False:
        state.add(4 if value else 5)
        return value
    if isinstance(value, int) and not isinstance(value, bool):
        number: int | float = int(value)
        if not -MAX_SAFE_INTEGER <= number <= MAX_SAFE_INTEGER:
            # As a JavaScript number: the nearest double, null beyond range.
            try:
                number = float(number)
            except OverflowError:
                state.add(4)
                return None
        state.add(len(js_number(number) or "null"))
        return number
    if isinstance(value, float):
        if not math.isfinite(value):
            state.add(4)
            return None
        number = 0 if value == 0 else float(value)
        state.add(len(js_number(number) or "null"))
        return number
    if value is UNDEFINED or isinstance(
        value, (FunctionType, BuiltinFunctionType, MethodType, ModuleType, type)
    ):
        return UNDEFINED
    try:
        return _convert_object(value, state, depth)
    except Exception:
        return _convert_string("[Unserializable]", state)


def to_json_value(value: Any, budget_bytes: int = 2**63) -> Any:
    """The JSON value of anything (UNDEFINED if it has none)."""
    return _convert(value, _State(budget_bytes), 0)


def _convert_whole(value: Any, budget_bytes: int) -> Any:
    state = _State(budget_bytes)
    converted = _convert(value, state, 0)
    return UNDEFINED if state.exceeded else converted


def prefix_within_json_bytes(text: str, max_bytes: int) -> str:
    """The longest prefix whose JSON-escaped UTF-8 form fits in max_bytes."""
    text = combine_surrogates(text)

    def size(end: int) -> int:
        return utf8_length(js_quote(text[:end])) - 2

    if size(len(text)) <= max_bytes:
        return text
    low, high = 0, len(text)
    while low < high:
        middle = (low + high + 1) // 2
        if size(middle) <= max_bytes:
            low = middle
        else:
            high = middle - 1
    return text[:low]


class Payload(NamedTuple):
    value: Any
    truncated: bool


def _truncation_marker(partial: Any, sha256: str | None, max_bytes: int) -> dict[str, Any]:
    text = partial if isinstance(partial, str) else dumps(partial)
    marker: dict[str, Any] = {TRUNCATED_KEY: True, "limitBytes": max_bytes}
    if sha256 is not None:
        marker[TRUNCATED_SHA256_KEY] = sha256
    marker["preview"] = ""
    overhead = utf8_length(dumps(marker)) + utf8_length(ELLIPSIS)
    marker["preview"] = prefix_within_json_bytes(text, max(0, max_bytes - overhead)) + ELLIPSIS
    return marker


def serialize_payload(value: Any, max_bytes: int) -> Payload | None:
    """One payload field; None when it has no JSON form. Over max_bytes: a truncation marker."""
    state = _State(max_bytes)
    converted = _convert(value, state, 0)
    if converted is UNDEFINED:
        return None
    if not state.exceeded and utf8_length(dumps(converted)) <= max_bytes:
        return Payload(converted, False)
    whole = (
        _convert_whole(value, max_bytes * TRUNCATED_HASH_LIMIT_FACTOR) if state.exceeded else converted
    )
    sha256 = None if whole is UNDEFINED else canonical_sha256(whole)
    return Payload(_truncation_marker(converted, sha256, max_bytes), True)


def describe_error(error: BaseException) -> dict[str, Any]:
    """The span error for an exception: type, message and stack."""
    result: dict[str, Any] = {
        "message": clamp_text(safe_string(error), MAX_ERROR_TEXT_LENGTH),
    }
    error_type = clamp_label(type(error).__name__)
    if error_type is not None:
        result["type"] = error_type
    try:
        stack = "".join(traceback.format_exception(type(error), error, error.__traceback__))
    except Exception:
        stack = ""
    if stack:
        result["stack"] = clamp_text(stack, MAX_ERROR_TEXT_LENGTH)
    return result


__all__ = [
    "UNDEFINED",
    "Payload",
    "clamp_cost_usd",
    "clamp_label",
    "clamp_text",
    "clamp_token_count",
    "describe_error",
    "prefix_within_json_bytes",
    "safe_string",
    "sanitize_text",
    "serialize_payload",
    "to_json_value",
]
