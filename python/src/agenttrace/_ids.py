from __future__ import annotations

import os
from collections.abc import Callable

RandomBytes = Callable[[int], bytes]

INVALID_TRACE_ID = "0" * 32
INVALID_SPAN_ID = "0" * 16


def _random_hex(size: int, random: RandomBytes) -> str:
    while True:
        data = random(size)
        if any(data):
            return data.hex()


def new_trace_id(random: RandomBytes = os.urandom) -> str:
    """32 lowercase hex characters, never all zeros."""
    return _random_hex(16, random)


def new_span_id(random: RandomBytes = os.urandom) -> str:
    """16 lowercase hex characters, never all zeros."""
    return _random_hex(8, random)
