"""Python reproduces the TypeScript SDK's JSON byte for byte.

fixtures/contract/canonical.json is written by the TypeScript SDK (see
packages/sdk/test/helpers/contract-fixture.ts); every vector must match.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from agenttrace._json import canonical_json, canonical_sha256, dumps
from agenttrace._serialize import serialize_payload, to_json_value

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[2] / "fixtures" / "contract" / "canonical.json").read_text("utf-8")
)


def decode(tagged: Any) -> Any:
    if isinstance(tagged, list):
        return [decode(item) for item in tagged]
    if isinstance(tagged, dict):
        if "$float" in tagged:
            return float(tagged["$float"])
        if "$int" in tagged:
            return int(tagged["$int"])
        if "$bytes" in tagged:
            return bytes.fromhex(tagged["$bytes"])
        return {key: decode(value) for key, value in tagged["$object"]}
    return tagged


def as_ints(value: Any) -> Any:
    """The same value with integral floats as Python ints: both must give the same JSON."""
    if isinstance(value, float) and value.is_integer() and abs(value) < 2**53:
        return int(value)
    if isinstance(value, list):
        return [as_ints(item) for item in value]
    if isinstance(value, dict):
        return {key: as_ints(item) for key, item in value.items()}
    return value


@pytest.mark.parametrize("vector", FIXTURE["values"], ids=lambda vector: vector["name"])
def test_value_vector(vector: dict[str, Any]) -> None:
    for value in (decode(vector["input"]), as_ints(decode(vector["input"]))):
        sanitized = to_json_value(value)
        assert dumps(sanitized) == vector["sanitized"]
        if vector["canonicalRaw"] is not None:  # None: binary input, not a JSON value
            assert canonical_json(value) == vector["canonicalRaw"]
        assert canonical_json(sanitized) == vector["canonical"]
        assert canonical_sha256(sanitized) == vector["sha256"]


@pytest.mark.parametrize("vector", FIXTURE["payloads"], ids=lambda vector: vector["name"])
def test_payload_vector(vector: dict[str, Any]) -> None:
    payload = serialize_payload(decode(vector["input"]), vector["maxBytes"])
    assert payload is not None
    assert payload.truncated is vector["truncated"]
    assert dumps(payload.value) == vector["json"]


def test_every_vector_is_present() -> None:
    assert len(FIXTURE["values"]) >= 47
    assert sum('"$bytes"' in json.dumps(vector["input"]) for vector in FIXTURE["values"]) >= 7
    assert len(FIXTURE["payloads"]) >= 10
