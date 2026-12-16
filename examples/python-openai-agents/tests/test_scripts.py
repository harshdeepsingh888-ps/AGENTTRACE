"""What main.py and replay.py print: the replay command, and each replayed step's time."""

from __future__ import annotations

import os
import sys
from types import SimpleNamespace

import config
import main
import pytest
import replay


def step(mode: str, duration_ms: float | None) -> SimpleNamespace:
    return SimpleNamespace(mode=mode, duration_ms=duration_ms)


def test_a_served_step_shows_the_time_serving_took() -> None:
    # Serving is not free: the provider's response object is built from the recording.
    assert replay.describe(step("cached", 41.4)) == "served from recording (41 ms, $0)"
    assert replay.describe(step("cached", None)) == "served from recording ($0)"
    assert replay.describe(step("live", 20.6)) == "ran live (21 ms)"


def test_the_replay_hint_names_the_python_running_main(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    venv_python = tmp_path / ".venv" / "bin" / "python"
    monkeypatch.setattr(sys, "executable", str(venv_python))
    monkeypatch.chdir(tmp_path)
    assert main.interpreter() == os.path.join(".venv", "bin", "python")

    elsewhere = tmp_path / "other"
    elsewhere.mkdir()
    monkeypatch.chdir(elsewhere)
    assert main.interpreter() == str(venv_python)


def test_a_python_beside_main_is_named_as_a_path(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "executable", str(tmp_path / "python"))
    monkeypatch.chdir(tmp_path)
    assert main.interpreter() == os.path.join(".", "python")


def test_a_path_with_spaces_is_quoted(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    spaced = tmp_path / "my envs" / "python"
    elsewhere = tmp_path / "other"
    elsewhere.mkdir()
    monkeypatch.setattr(sys, "executable", str(spaced))
    monkeypatch.chdir(elsewhere)
    assert main.interpreter() == f'"{spaced}"'


def test_the_api_is_called_at_127_0_0_1_and_the_viewer_opened_at_localhost(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("REINCARN8_BASE_URL", raising=False)
    assert config.base_url() == "http://127.0.0.1:4000"
    assert config.viewer_url() == "http://localhost:4000"

    monkeypatch.setenv("REINCARN8_BASE_URL", "http://127.0.0.1:4100/")
    assert config.viewer_url() == "http://localhost:4100"


@pytest.mark.parametrize(
    "url", ["https://traces.example.com", "http://127.0.0.10:4000", "http://127.0.0.1.nip.io", "https://traces.example.com/at"]
)
def test_another_servers_address_is_used_as_it_is(url: str, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("REINCARN8_BASE_URL", f"{url}/")
    assert config.base_url() == config.viewer_url() == url
