"""Cassette tests: record an agent run once, then replay it in every test run, offline.

    from reincarn8.testing import cassette_test

    def test_weather_agent():
        run = cassette_test(weather_agent, "tests/cassettes/weather.json")
        assert "Paris" in run.value

REINCARN8_RECORD picks what happens:

- ``none`` (the default): replay the cassette; a missing cassette fails the test;
- ``missing``: record the cassette if it does not exist yet, else replay it;
- ``all``: record again, overwriting the cassette.

A replay serves every llm, tool and retrieval call from the cassette, so no
provider is called; a divergence (a call with another input, a missing or an
unexpected call) fails the test. With REINCARN8_REPORT_DIR set, each run
writes a JSON report there. With pytest, the ``reincarn8_cassette`` fixture
names the cassette after the test: ``tests/cassettes/<test name>.json``.
"""

from __future__ import annotations

import json
import os
import re
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ._replay_session import RecordResult, ReplayResult
from ._serialize import UNDEFINED, to_json_value
from ._tracer import Reincarn8, get_default_reincarn8

RECORD_MODES = ("none", "missing", "all")


class CassetteMismatch(AssertionError):
    """The replay did not follow the cassette."""

    def __init__(self, message: str, result: ReplayResult) -> None:
        super().__init__(message)
        self.result = result


@dataclass
class CassetteRun:
    #: "recorded" or "replayed".
    mode: str
    cassette_path: Path
    record: RecordResult | None = None
    replay: ReplayResult | None = None

    @property
    def value(self) -> Any:
        """What the function returned."""
        outcome = self.replay.outcome if self.replay is not None else self.record.outcome  # type: ignore[union-attr]
        return outcome.value


def record_mode(env: Any = None) -> str:
    mode = (env if env is not None else os.environ).get("REINCARN8_RECORD", "none").strip().lower() or "none"
    if mode not in RECORD_MODES:
        raise ValueError(f"REINCARN8_RECORD must be one of {', '.join(RECORD_MODES)}, not {mode!r}")
    return mode


def _resolve(reincarn8: Reincarn8 | None) -> Reincarn8:
    found = reincarn8 or get_default_reincarn8()
    if found is None:
        raise RuntimeError("cassette_test needs a Reincarn8: pass reincarn8=, or create one before the test runs")
    return found


def _should_record(path: Path, mode: str) -> bool:
    return mode == "all" or (mode == "missing" and not path.exists())


def _write_cassette(path: Path, result: RecordResult) -> None:
    if result.cassette is None:
        raise AssertionError("the function started no trace, so there is nothing to record")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(result.cassette, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def _load_cassette(path: Path) -> dict[str, Any]:
    if not path.exists():
        raise AssertionError(
            f"no cassette at {path}: record it with REINCARN8_RECORD=missing (or all)"
        )
    return json.loads(path.read_text(encoding="utf-8"))


def _report(name: str, run: CassetteRun) -> None:
    directory = os.environ.get("REINCARN8_REPORT_DIR")
    if not directory:
        return
    report: dict[str, Any] = {"name": name, "mode": run.mode, "cassette": str(run.cassette_path)}
    if run.replay is not None:
        report["replay"] = run.replay.to_json()
    elif run.record is not None:
        outcome: dict[str, Any] = {"ok": run.record.outcome.ok}
        if run.record.outcome.ok:
            value = to_json_value(run.record.outcome.value)
            if value is not UNDEFINED:
                outcome["value"] = value
        else:
            outcome["error"] = repr(run.record.outcome.error)
        report["record"] = {"traceId": run.record.trace_id, "outcome": outcome}
    target = Path(directory)
    target.mkdir(parents=True, exist_ok=True)
    safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", name).strip("_") or "cassette"
    (target / f"{safe}.json").write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def _check(result: ReplayResult, allow_divergences: bool) -> None:
    problems = [f"- {d.kind} ({d.region}): {d.message}" for d in result.divergences]
    if result.outcome.ok and (allow_divergences or not problems):
        return
    if not result.outcome.ok and result.outcome.error is not None and not problems:
        raise result.outcome.error
    raise CassetteMismatch("the replay did not follow the cassette:\n" + "\n".join(problems), result)


def cassette_test(
    fn: Callable[[], Any],
    cassette: str | os.PathLike[str],
    *,
    reincarn8: Reincarn8 | None = None,
    live_tools: Any = (),
    on_divergence: str = "error",
    record: str | None = None,
    name: str | None = None,
    allow_divergences: bool = False,
) -> CassetteRun:
    """Records fn() into the cassette, or replays it from there (see the module docs)."""
    reincarn8 = _resolve(reincarn8)
    path = Path(cassette)
    label = name or path.stem
    if _should_record(path, record or record_mode()):
        recorded = reincarn8.record(fn)
        _write_cassette(path, recorded)
        run = CassetteRun("recorded", path, record=recorded)
        _report(label, run)
        recorded.outcome.unwrap()
        return run
    result = reincarn8.replay(
        fn, cassette=_load_cassette(path), live_tools=live_tools, on_divergence=on_divergence
    )
    run = CassetteRun("replayed", path, replay=result)
    _report(label, run)
    _check(result, allow_divergences)
    return run


async def acassette_test(
    fn: Callable[[], Any],
    cassette: str | os.PathLike[str],
    *,
    reincarn8: Reincarn8 | None = None,
    live_tools: Any = (),
    on_divergence: str = "error",
    record: str | None = None,
    name: str | None = None,
    allow_divergences: bool = False,
) -> CassetteRun:
    """cassette_test() for an async function."""
    reincarn8 = _resolve(reincarn8)
    path = Path(cassette)
    label = name or path.stem
    if _should_record(path, record or record_mode()):
        recorded = await reincarn8.arecord(fn)
        _write_cassette(path, recorded)
        run = CassetteRun("recorded", path, record=recorded)
        _report(label, run)
        recorded.outcome.unwrap()
        return run
    result = await reincarn8.areplay(
        fn, cassette=_load_cassette(path), live_tools=live_tools, on_divergence=on_divergence
    )
    run = CassetteRun("replayed", path, replay=result)
    _report(label, run)
    _check(result, allow_divergences)
    return run


class CassetteRunner:
    """What the reincarn8_cassette fixture gives a test: cassette_test with the cassette named
    after the test."""

    def __init__(self, path: Path, name: str) -> None:
        self.path = path
        self.name = name

    def __call__(self, fn: Callable[[], Any], **options: Any) -> CassetteRun:
        return cassette_test(fn, options.pop("cassette", self.path), name=options.pop("name", self.name), **options)

    async def arun(self, fn: Callable[[], Any], **options: Any) -> CassetteRun:
        return await acassette_test(
            fn, options.pop("cassette", self.path), name=options.pop("name", self.name), **options
        )


def cassette_path_for(test_file: str | os.PathLike[str], test_name: str) -> Path:
    safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", test_name).strip("_")
    return Path(test_file).parent / "cassettes" / f"{safe}.json"


try:  # The pytest plugin, registered by the package's pytest11 entry point.
    import pytest

    @pytest.fixture
    def reincarn8_cassette(request: Any) -> CassetteRunner:
        """cassette_test, with the cassette at tests/cassettes/<test name>.json beside the test file."""
        return CassetteRunner(cassette_path_for(request.path, request.node.name), request.node.nodeid)

except ImportError:  # pragma: no cover - pytest is optional
    pass


__all__ = [
    "RECORD_MODES",
    "CassetteMismatch",
    "CassetteRun",
    "CassetteRunner",
    "acassette_test",
    "cassette_path_for",
    "cassette_test",
    "record_mode",
]
