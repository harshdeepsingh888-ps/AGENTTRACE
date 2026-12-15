"""Obsyra for Python: trace agent runs, wrap LLM clients, replay recorded traces.

    from obsyra import Obsyra

    obs = Obsyra()  # OBSYRA_API_KEY, OBSYRA_BASE_URL

    with obs.trace("answer", input=question) as span:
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
from ._tracer import Obsyra, SpanHandle
from ._version import SDK_VERSION
from .llm import wrap_anthropic, wrap_openai

__version__ = SDK_VERSION

__all__ = [
    "SDK_VERSION",
    "Divergence",
    "Obsyra",
    "Outcome",
    "Problem",
    "RecordResult",
    "RecordedCallError",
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
