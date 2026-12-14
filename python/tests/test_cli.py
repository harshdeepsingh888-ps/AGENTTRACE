"""`python -m agenttrace`, run as a user runs it, against a fake server (packages/cli/test/cli.test.ts, in Python).

The commands, flags, exit codes and output match packages/cli. Only the program name in the help and usage lines
(`python -m agenttrace`), the version, and error text quoted from the runtime (a file or JSON error) differ.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

from agenttrace import _cli
from agenttrace._version import SDK_VERSION

TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
KEY = "at_test_key"


def cli_span(index: int, parent: str | None, name: str, kind: str, status: str = "ok", model: str | None = None,
             tokens: tuple[int | None, int | None] = (None, None)) -> dict[str, Any]:
    return {"spanId": f"a00000000000000{index}", "parentSpanId": parent, "name": name, "kind": kind, "status": status,
            "model": model, "usage": {"inputTokens": tokens[0], "outputTokens": tokens[1], "costUsd": None}}


ROOT = "a000000000000001"
CASSETTE = {
    "format": "agenttrace.cassette",
    "version": 1,
    "exportedAt": "2026-05-01T09:00:02.000Z",
    "trace": {"traceId": TRACE_ID, "name": "Weather Agent", "status": "ok", "startedAt": "2026-05-01T09:00:00.000Z",
              "endedAt": "2026-05-01T09:00:01.500Z", "durationMs": 1500, "spanCount": 4},
    "spans": [
        cli_span(1, None, "weather-agent", "agent"),
        cli_span(2, ROOT, "chat", "llm", model="gpt-4o-mini", tokens=(120, 30)),
        cli_span(3, ROOT, "get_weather", "tool", status="error"),
        cli_span(4, ROOT, "chat", "llm", model="gpt-4o-mini", tokens=(160, 20)),
    ],
}

#: What the fake server answers for each trace id: a status and a raw body.
ANSWERS = {
    TRACE_ID: (200, json.dumps(CASSETTE)),
    "0000000000000000000000000000dead": (404, '{"error":{"code":"not_found","message":"Trace not found"}}'),
    "00000000000000000000000000000409": (
        409, '{"error":{"code":"trace_incomplete","message":"Trace has no root span yet, so it cannot be replayed."}}'
    ),
    "00000000000000000000000000000500": (500, '{"error":{"code":"internal","message":"boom"}}'),
    "0000000000000000000000000000bad0": (200, '{"format":"something-else"}'),
    # JSON whose numbers and strings JSON.stringify writes differently from json.dumps.
    "000000000000000000000000000000dd": (200, (
        '{"format":"agenttrace.cassette","version":1,"trace":{"traceId":"000000000000000000000000000000dd",'
        '"name":"M\\u00e9t\\u00e9o \\u2602 \\u0001 \\ud800","status":"ok","durationMs":1500.0,"spanCount":1},'
        '"spans":[{"spanId":"b1","parentSpanId":null,"name":"x","kind":"llm","status":"ok",'
        '"numbers":[1.0,0.00001,1e-7,1e21,12345678901234567890,-0.0,1e400],"empty":{},"none":[]}]}'
    )),
}
#: JSON.stringify(<the body above>, null, 2), as packages/cli writes it (produced by Node).
ODD_FILE = (
    '{\n  "format": "agenttrace.cassette",\n  "version": 1,\n  "trace": {\n'
    '    "traceId": "000000000000000000000000000000dd",\n    "name": "Météo ☂ \\u0001 \\ud800",\n'
    '    "status": "ok",\n    "durationMs": 1500,\n    "spanCount": 1\n  },\n  "spans": [\n    {\n'
    '      "spanId": "b1",\n      "parentSpanId": null,\n      "name": "x",\n      "kind": "llm",\n'
    '      "status": "ok",\n      "numbers": [\n        1,\n        0.00001,\n        1e-7,\n        1e+21,\n'
    '        12345678901234567000,\n        0,\n        null\n      ],\n      "empty": {},\n      "none": []\n'
    '    }\n  ]\n}\n'
)


class Server:
    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        server = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args: Any) -> None:
                pass

            def do_GET(self) -> None:
                server.requests.append({"path": self.path, "authorization": self.headers.get("Authorization")})
                if self.headers.get("Authorization") != f"Bearer {KEY}":
                    status, body = 401, '{"error":{"code":"unauthorized","message":"Invalid API key"}}'
                else:
                    parts = self.path.split("/")
                    trace_id = parts[3] if len(parts) == 5 and parts[4] == "cassette" else ""
                    status, body = ANSWERS.get(trace_id, (404, '{"error":{"code":"not_found","message":"no"}}'))
                data = body.encode("utf-8")
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.http.server_address[1]}"
        threading.Thread(target=self.http.serve_forever, daemon=True).start()


@pytest.fixture(scope="module")
def server() -> Iterator[Server]:
    fake = Server()
    yield fake
    fake.http.shutdown()


class Run:
    def __init__(self, done: subprocess.CompletedProcess[bytes]) -> None:
        self.code = done.returncode
        self.stdout = done.stdout.decode("utf-8").replace("\r\n", "\n")
        self.stderr = done.stderr.decode("utf-8").replace("\r\n", "\n")


@pytest.fixture
def run(server: Server, tmp_path: Path):
    def run(*args: str, cwd: Path = tmp_path, **env: str) -> Run:
        environment = {**os.environ, "AGENTTRACE_BASE_URL": server.url, "AGENTTRACE_API_KEY": KEY,
                       "PYTHONIOENCODING": "utf-8", **env}
        return Run(subprocess.run([sys.executable, "-m", "agenttrace", *args], cwd=cwd, env=environment,
                                  capture_output=True, timeout=60, check=False))

    return run


def test_help_and_version_exit_0_and_no_command_prints_the_help_and_exits_2(run) -> None:
    help_run = run("--help")
    assert help_run.code == 0
    assert "python -m agenttrace pull <traceId> [-o <file>]" in help_run.stdout
    assert "AGENTTRACE_API_KEY" in help_run.stdout
    assert run("-h").stdout == run("help").stdout == help_run.stdout

    version = run("--version")
    assert (version.code, version.stdout) == (0, f"{SDK_VERSION}\n")

    none = run()
    assert none.code == 2 and "Usage:" in none.stdout


def test_pull_saves_the_cassette_under_agenttrace_cassettes(run, server: Server, tmp_path: Path) -> None:
    result = run("pull", TRACE_ID.upper())
    assert result.code == 0, result.stderr
    file = os.path.join(".agenttrace", "cassettes", "weather-agent-4bf92f35.cassette.json")
    assert result.stdout == f"Saved trace {TRACE_ID} (4 spans) to {file}\n"
    data = (tmp_path / file).read_bytes()
    assert json.loads(data) == CASSETTE
    assert data.endswith(b"}\n") and b"\r" not in data, "pretty JSON, LF, a final newline"
    assert data.decode() == json.dumps(CASSETTE, indent=2) + "\n"
    assert server.requests[-1] == {"path": f"/v1/traces/{TRACE_ID}/cassette", "authorization": f"Bearer {KEY}"}


@pytest.mark.parametrize("flag", [["-o", "{f}"], ["--output", "{f}"], ["--output={f}"], ["-o{f}"]])
def test_pull_o_writes_where_it_is_told_creating_the_folders(run, tmp_path: Path, flag: list[str]) -> None:
    file = tmp_path / "nested" / "dir" / "mine.cassette.json"
    result = run("pull", TRACE_ID, *(part.format(f=file) for part in flag))
    assert result.code == 0, result.stderr
    assert json.loads(file.read_text(encoding="utf-8")) == CASSETTE
    assert result.stdout == f"Saved trace {TRACE_ID} (4 spans) to {file}\n"


def test_pull_writes_the_file_as_json_stringify_does(run, tmp_path: Path) -> None:
    result = run("pull", "000000000000000000000000000000dd", "-o", "odd.json")
    assert result.code == 0, result.stderr
    assert (tmp_path / "odd.json").read_bytes() == ODD_FILE.encode("utf-8")
    assert result.stdout == "Saved trace 000000000000000000000000000000dd (1 span) to odd.json\n"


def test_pull_401_404_409_and_other_statuses_fail_with_exit_1_and_say_why(run, tmp_path: Path) -> None:
    unauthorized = run("pull", TRACE_ID, AGENTTRACE_API_KEY="wrong")
    assert unauthorized.code == 1
    assert unauthorized.stderr == (
        "agenttrace: The server refused the API key (401). Check AGENTTRACE_API_KEY. Invalid API key\n"
    )
    assert "wrong" not in unauthorized.stderr, "the key is never printed"

    missing = run("pull", "0000000000000000000000000000dead")
    assert (missing.code, missing.stderr) == (
        1, "agenttrace: Trace 0000000000000000000000000000dead was not found (404) in this key's project.\n"
    )
    conflict = run("pull", "00000000000000000000000000000409")
    assert (conflict.code, conflict.stderr) == (1, (
        "agenttrace: Trace 00000000000000000000000000000409 cannot be downloaded as a cassette (409 trace_incomplete): "
        "Trace has no root span yet, so it cannot be replayed.\n"
    ))
    failed = run("pull", "00000000000000000000000000000500")
    assert (failed.code, failed.stderr) == (1, "agenttrace: The server answered 500: boom\n")
    other = run("pull", "0000000000000000000000000000bad0")
    assert (other.code, other.stderr) == (1, (
        "agenttrace: The server's answer is not a cassette: "
        'not an AgentTrace cassette (its "format" is not "agenttrace.cassette")\n'
    ))
    assert not (tmp_path / ".agenttrace").exists(), "nothing is written on failure"


def test_pull_an_unreachable_server_fails_with_exit_1(run, tmp_path: Path) -> None:
    result = run("pull", TRACE_ID, AGENTTRACE_BASE_URL="http://127.0.0.1:9/")
    assert result.code == 1
    assert result.stderr.startswith("agenttrace: Could not reach the AgentTrace server at http://127.0.0.1:9: ")
    assert result.stderr.endswith(". Is it running? (AGENTTRACE_BASE_URL)\n")


@pytest.mark.parametrize(("args", "message"), [
    (["pull"], "pull takes one trace id: python -m agenttrace pull <traceId> [-o <file>]"),
    (["pull", TRACE_ID, TRACE_ID], "pull takes one trace id: python -m agenttrace pull <traceId> [-o <file>]"),
    (["pull", "not-a-trace"], '"not-a-trace" is not a trace id (32 hex characters)'),
    (["pull", TRACE_ID, "--nope"], "Unknown option '--nope'. To specify a positional argument starting with a '-', "
                                   "place it at the end of the command after '--', as in '-- \"--nope\""),
    (["pull", TRACE_ID, "-x"], "Unknown option '-x'. To specify a positional argument starting with a '-', "
                               "place it at the end of the command after '--', as in '-- \"-x\""),
    (["pull", TRACE_ID, "-o"], "Option '-o, --output <value>' argument missing"),
    (["pull", TRACE_ID, "-o", "-x"], "Option '-o' argument is ambiguous.\nDid you forget to specify the option "
                                     "argument for '-o'?\nTo specify an option argument starting with a dash use "
                                     "'--output=-XYZ' or '-o-XYZ'."),
    (["inspect"], "inspect takes one file: python -m agenttrace inspect <file>"),
    (["inspect", "--x", "a.json"], "Unknown option '--x'. To specify a positional argument starting with a '-', "
                                   "place it at the end of the command after '--', as in '-- \"--x\""),
    (["frobnicate"], 'Unknown command "frobnicate". Run python -m agenttrace --help.'),
])
def test_wrong_arguments_exit_2(run, args: list[str], message: str) -> None:
    result = run(*args)
    assert (result.code, result.stderr) == (2, f"agenttrace: {message}\n")


def test_a_missing_key_exits_2(run) -> None:
    result = run("pull", TRACE_ID, AGENTTRACE_API_KEY="  ")
    assert (result.code, result.stderr) == (
        2, "agenttrace: AGENTTRACE_API_KEY is not set. Create a key with npm run keys:create and set it.\n"
    )


def test_double_dash_ends_the_options(run, tmp_path: Path) -> None:
    result = run("pull", "-o", "x.json", "--", TRACE_ID)
    assert result.code == 0, result.stderr
    assert (tmp_path / "x.json").exists()


def test_inspect_prints_the_tree(run, tmp_path: Path) -> None:
    (tmp_path / "inspect.cassette.json").write_text(json.dumps(CASSETTE), encoding="utf-8")
    result = run("inspect", "inspect.cassette.json")
    assert result.code == 0, result.stderr
    assert result.stdout.splitlines() == [
        f"Trace {TRACE_ID}  Weather Agent  ok  4 spans  1500 ms",
        "`- agent  weather-agent  ok",
        "   |- llm  chat (gpt-4o-mini)  ok  120 in / 30 out tokens",
        "   |- tool  get_weather  error",
        "   `- llm  chat (gpt-4o-mini)  ok  160 in / 20 out tokens",
    ]


def test_inspect_nests_shows_orphans_at_the_top_and_fills_in_what_is_missing(run, tmp_path: Path) -> None:
    cassette = {**CASSETTE, "trace": {"traceId": TRACE_ID, "name": None, "status": None, "durationMs": None,
                                      "spanCount": 1}, "spans": [
        cli_span(1, None, "root", "agent"),
        cli_span(2, ROOT, "child", "tool", tokens=(5, None)),
        cli_span(3, "a000000000000002", "grandchild", "llm", model="", tokens=(None, 7)),
        cli_span(5, "a00000000000000f", "orphan", "agent", status=None),  # its parent is not in the cassette
    ]}
    (tmp_path / "c.json").write_text(json.dumps(cassette), encoding="utf-8")
    assert run("inspect", "c.json").stdout.splitlines() == [
        f"Trace {TRACE_ID}  (no root)  ?  1 span",
        "|- agent  root  ok",
        "|  `- tool  child  ok  5 in / ? out tokens",
        "|     `- llm  grandchild  ok  ? in / 7 out tokens",
        "`- agent  orphan  null",
    ]


def test_inspect_prints_a_lone_surrogate_as_node_does(run, tmp_path: Path) -> None:
    (tmp_path / "odd.json").write_text(ANSWERS["000000000000000000000000000000dd"][1], encoding="utf-8")
    result = run("inspect", "odd.json")
    assert result.stdout.splitlines()[0] == (
        "Trace 000000000000000000000000000000dd  Météo ☂ \x01 \ufffd  ok  1 span  1500 ms"
    )


@pytest.mark.parametrize(("text", "message"), [
    ('{"format":"something-else"}', 'not an AgentTrace cassette (its "format" is not "agenttrace.cassette")'),
    ('{"format":"agenttrace.cassette"}', "cassette version undefined is not supported; this CLI reads version 1"),
    ('{"format":"agenttrace.cassette","version":{"a":[1,"x  y"]}}',
     'cassette version {"a":[1,"x  y"]} is not supported; this CLI reads version 1'),
    ('{"format":"agenttrace.cassette","version":1}', 'the cassette has no "trace" with a traceId'),
    ('{"format":"agenttrace.cassette","version":1,"trace":{"traceId":"t"}}', 'the cassette has no "spans" list'),
    ('{"format":"agenttrace.cassette","version":1,"trace":{"traceId":"t"},"spans":[{"spanId":"a","name":"b"}]}',
     "span 0 has no spanId, name or kind"),
])
def test_inspect_says_what_is_wrong_with_a_cassette(run, tmp_path: Path, text: str, message: str) -> None:
    (tmp_path / "c.json").write_text(text, encoding="utf-8")
    result = run("inspect", "c.json")
    assert (result.code, result.stderr) == (1, f"agenttrace: c.json: {message}\n")


def test_inspect_fails_with_exit_1_on_a_missing_file_or_bad_json(run, tmp_path: Path) -> None:
    missing = run("inspect", "nope.json")
    assert missing.code == 1 and missing.stderr.startswith("agenttrace: Could not read nope.json: ")
    (tmp_path / "bad.json").write_text("{ nope", encoding="utf-8")
    bad = run("inspect", "bad.json")
    assert bad.code == 1 and bad.stderr.startswith("agenttrace: bad.json is not JSON: ")
    (tmp_path / "nan.json").write_text('{"a": NaN}', encoding="utf-8")
    assert run("inspect", "nan.json").stderr.startswith("agenttrace: nan.json is not JSON: ")


#: (JSON text, what JSON.stringify(JSON.parse(text)) gives), produced by Node.
JS_NUMBERS = [
    ("0.00001", "0.00001"), ("0.000001", "0.000001"), ("1e-7", "1e-7"),
    ("123456789012345678901234", "1.2345678901234569e+23"), ("1e21", "1e+21"), ("1e20", "100000000000000000000"),
    ("12345678901234567890", "12345678901234567000"), ("-0.0", "0"), ("1.5e300", "1.5e+300"), ("0.1", "0.1"),
    ("2.5", "2.5"), ("100", "100"), ("1E2", "100"), ("3.0e-5", "0.00003"), ("1e400", "null"), ("-1e-400", "0"),
    ("9007199254740993", "9007199254740992"), ("1.0", "1"), ("-12.5e-9", "-1.25e-8"), ("5e-324", "5e-324"),
    ("1.7976931348623157e308", "1.7976931348623157e+308"), ("0.1234567890123456789", "0.12345678901234568"),
]


@pytest.mark.parametrize(("text", "expected"), JS_NUMBERS)
def test_numbers_are_written_as_javascript_writes_them(text: str, expected: str) -> None:
    assert _cli.js_stringify(_cli.parse_json(text)) == expected


def test_slug() -> None:
    assert _cli.slug("Weather agent!") == "weather-agent"
    assert _cli.slug(None) == _cli.slug("!!!") == "trace"
    assert _cli.slug("a" * 59 + "-b") == "a" * 59
    assert _cli.slug("  Météo: 2 days  ") == "m-t-o-2-days"
