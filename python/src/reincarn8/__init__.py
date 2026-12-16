"""Reincarn8 for Python: trace agent runs, wrap LLM clients, replay recorded traces.

    from reincarn8 import Reincarn8

    r8 = Reincarn8()  # REINCARN8_API_KEY, REINCARN8_BASE_URL

    with r8.trace("answer", input=question) as span:
        ...
"""

from ._exporter import Response, Stats
from ._replay_session import (
    Divergence,
    Outcome,
    RecordedCallError,
    RecordResult,
    ReplayBlockedError,
    ReplayDivergenceError,
    ReplayResult,
    ReplaySetupError,
    ReplayStep,
)
from ._report import Problem
from ._tracer import Reincarn8, SpanHandle
from ._version import SDK_VERSION
from .llm import wrap_anthropic, wrap_openai

__version__ = SDK_VERSION

__all__ = [
    "SDK_VERSION",
    "Divergence",
    "Outcome",
    "Problem",
    "RecordResult",
    "RecordedCallError",
    "Reincarn8",
    "ReplayBlockedError",
    "ReplayDivergenceError",
    "ReplayResult",
    "ReplaySetupError",
    "ReplayStep",
    "Response",
    "SpanHandle",
    "Stats",
    "__version__",
    "wrap_anthropic",
    "wrap_openai",
]
