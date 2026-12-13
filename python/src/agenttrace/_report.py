"""How the SDK reports its own problems. Nothing here raises."""

from __future__ import annotations

import logging
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

PROBLEM_TYPES = (
    "disabled",
    "invalid_option",
    "internal",
    "span_already_ended",
    "queue_full",
    "export_rejected",
    "unauthorized",
    "span_too_large",
    "export_failed",
)


@dataclass(frozen=True)
class Problem:
    """Something that went wrong inside the SDK. It never reaches user code as an exception."""

    type: str
    message: str
    error: BaseException | None = None


Logger = Callable[[Problem], None]
Report = Callable[..., None]

_log = logging.getLogger("agenttrace")


def default_logger() -> Logger:
    """Each problem type once, as a warning: a failure on every span must not flood the logs."""
    seen: set[str] = set()

    def log(problem: Problem) -> None:
        if problem.type in seen:
            return
        seen.add(problem.type)
        detail = "" if problem.error is None else f" ({type(problem.error).__name__}: {problem.error})"
        _log.warning("[agenttrace] %s%s", problem.message, detail)

    return log


def create_report(logger: Logger | None) -> Report:
    sink = logger or default_logger()

    def report(problem_type: str, message: str, error: Any = None) -> None:
        try:
            sink(Problem(problem_type, message, error if isinstance(error, BaseException) else None))
        except Exception:
            pass

    return report
