"""The default server URL is the IPv4 loopback address, not localhost.

Docker publishes the server on 127.0.0.1 only. On Windows, a connection to localhost tries ::1 first and takes about
2 seconds to fall back, and the SDK opens a connection for every request.
"""

from __future__ import annotations

from agenttrace import _cli, _tracer


def endpoint(env: dict[str, str]) -> str | None:
    return _tracer.resolve_config({}, {"AGENTTRACE_API_KEY": "at_x", **env}, lambda *_problem: None).endpoint


def test_the_sdk_sends_to_127_0_0_1_unless_told_otherwise() -> None:
    assert endpoint({}) == "http://127.0.0.1:4000/v1/spans"
    assert endpoint({"AGENTTRACE_BASE_URL": "http://localhost:4000"}) == "http://localhost:4000/v1/spans"


def test_the_command_line_has_the_same_default() -> None:
    assert _cli.DEFAULT_BASE_URL == _tracer.DEFAULT_BASE_URL
