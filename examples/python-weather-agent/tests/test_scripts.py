"""What main.py prints: the command that replays its trace."""

from __future__ import annotations

import os
import sys

import main
import pytest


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
