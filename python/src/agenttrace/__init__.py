"""AgentTrace for Python: trace agent runs, wrap LLM clients, replay recorded traces.

    from agenttrace import AgentTrace

    at = AgentTrace()  # AGENTTRACE_API_KEY, AGENTTRACE_BASE_URL

    with at.trace("answer", input=question) as span:
        ...
"""

from ._exporter import Response, Stats
from ._report import Problem
from ._tracer import AgentTrace, SpanHandle
from ._version import SDK_VERSION
from .llm import wrap_anthropic, wrap_openai

__version__ = SDK_VERSION

__all__ = [
    "SDK_VERSION",
    "AgentTrace",
    "Problem",
    "Response",
    "SpanHandle",
    "Stats",
    "__version__",
    "wrap_anthropic",
    "wrap_openai",
]
