"""`python -m agenttrace`: the command line, as packages/cli does it (`agenttrace pull`, `agenttrace inspect`).

The commands, flags, messages, exit codes and output match the TypeScript CLI. Arguments are read as Node's
parseArgs reads them (strict), and a pulled cassette is written byte for byte as JSON.stringify(body, null, 2)
writes it. No dependencies: urllib does the request.
"""

from __future__ import annotations

import json
import math
import os
import re
import sys
import urllib.error
from collections.abc import Callable, Mapping, Sequence
from typing import Any

from ._cassette import urllib_cassette_fetch
from ._version import SDK_VERSION

PROG = "python -m agenttrace"
DEFAULT_BASE_URL = "http://127.0.0.1:4000"  # not localhost: see _tracer.py
TRACE_ID = re.compile(r"^[0-9a-f]{32}$")

#: Exit codes: 0 done, 1 the command failed, 2 it was called wrongly.
OK = 0
FAILED = 1
USAGE = 2

HELP = f"""agenttrace: work with AgentTrace traces from the command line

Usage:
  {PROG} pull <traceId> [-o <file>]   Download a trace as a cassette file
  {PROG} inspect <file>               Print a cassette as a tree of spans
  {PROG} --help | --version

pull writes .agenttrace/cassettes/<name>-<first 8 of the trace id>.cassette.json
unless -o names another file. It reads:
  AGENTTRACE_BASE_URL   the server (default {DEFAULT_BASE_URL})
  AGENTTRACE_API_KEY    an API key of the trace's project (required)

Exit codes: 0 done, 1 the command failed, 2 wrong arguments or setup.
"""

Fetch = Callable[[str, dict[str, str]], tuple[int, str]]


class CliError(Exception):
    def __init__(self, message: str, exit_code: int) -> None:
        super().__init__(message)
        self.exit_code = exit_code


# -- JavaScript's JSON ---------------------------------------------------------------------------------------------

#: What a JavaScript template literal prints for a missing property.
UNDEFINED: Any = object()


def _reject_constant(name: str) -> Any:
    raise ValueError(f"{name} is not valid JSON")


def parse_json(text: str) -> Any:
    """JSON.parse: NaN and Infinity are not JSON."""
    return json.loads(text, parse_constant=_reject_constant)


def js_number(value: float | int) -> str:
    """A number as JavaScript prints it (Number.prototype.toString): 1 not 1.0, 1e-7 not 1e-07, 0.00001 not 1e-05.
    An integer past 2**53 is the double JavaScript would hold."""
    if isinstance(value, int) and abs(value) < 2**53:
        return str(value)
    number = float(value)
    if not math.isfinite(number):
        return "null"  # JSON.stringify(Infinity)
    if number == 0:
        return "0"  # -0 too
    text = repr(abs(number))  # the shortest digits that read back as the same double, as in JavaScript
    mantissa, _, exponent = text.partition("e")
    point = mantissa.find(".")
    digits = mantissa.replace(".", "")
    position = (point if point >= 0 else len(mantissa)) + int(exponent or 0)
    stripped = digits.lstrip("0")
    position -= len(digits) - len(stripped)
    digits = stripped.rstrip("0")
    count = len(digits)
    if count <= position <= 21:
        result = digits + "0" * (position - count)
    elif 0 < position <= 21:
        result = f"{digits[:position]}.{digits[position:]}"
    elif -6 < position <= 0:
        result = "0." + "0" * -position + digits
    else:
        power = position - 1
        result = digits[0] + (f".{digits[1:]}" if count > 1 else "") + f"e{'+' if power >= 0 else '-'}{abs(power)}"
    return f"-{result}" if number < 0 else result


_LONE_SURROGATE = re.compile("[\ud800-\udfff]")


def _js_string(text: str) -> str:
    # JSON.stringify escapes a lone surrogate; json.dumps would write it raw, which UTF-8 cannot hold.
    return _LONE_SURROGATE.sub(lambda found: f"\\u{ord(found.group()):04x}", json.dumps(text, ensure_ascii=False))


def js_stringify(value: Any, indent: str | None = "  ", depth: int = 0) -> str:
    """JSON.stringify(value, null, 2) for parsed JSON; JSON.stringify(value) with indent=None."""
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, (int, float)):
        return js_number(value)
    if isinstance(value, str):
        return _js_string(value)
    if isinstance(value, list):
        items = [js_stringify(item, indent, depth + 1) for item in value]
        return _container("[", items, "]", indent, depth)
    if isinstance(value, dict):
        colon = ":" if indent is None else ": "
        entries = [f"{_js_string(key)}{colon}{js_stringify(item, indent, depth + 1)}" for key, item in value.items()]
        return _container("{", entries, "}", indent, depth)
    raise TypeError(f"not JSON: {type(value).__name__}")


def _container(start: str, items: list[str], end: str, indent: str | None, depth: int) -> str:
    if not items:
        return start + end
    if indent is None:
        return start + ",".join(items) + end
    inner = indent * (depth + 1)
    return f"{start}\n{inner}" + f",\n{inner}".join(items) + f"\n{indent * depth}{end}"


def js_text(value: Any) -> str:
    """What `${value}` prints in JavaScript, for a parsed JSON value."""
    if value is UNDEFINED:
        return "undefined"
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return js_number(value)
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return ",".join("" if item is None else js_text(item) for item in value)
    return "[object Object]"


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


# -- cassettes (packages/cli/src/cassette.ts) ----------------------------------------------------------------------


def read_cassette(value: Any) -> dict[str, Any] | str:
    """The cassette, or a sentence saying what is wrong with it."""
    if not isinstance(value, dict) or value.get("format") != "agenttrace.cassette":
        return 'not an AgentTrace cassette (its "format" is not "agenttrace.cassette")'
    version = value.get("version", UNDEFINED)
    if not _is_number(version) or version != 1:
        shown = "undefined" if version is UNDEFINED else js_stringify(version, None)
        return f"cassette version {shown} is not supported; this CLI reads version 1"
    trace = value.get("trace")
    if not isinstance(trace, dict) or not isinstance(trace.get("traceId"), str):
        return 'the cassette has no "trace" with a traceId'
    spans = value.get("spans")
    if not isinstance(spans, list):
        return 'the cassette has no "spans" list'
    for index, span in enumerate(spans):
        if not isinstance(span, dict) or not all(isinstance(span.get(key), str) for key in ("spanId", "name", "kind")):
            return f"span {index} has no spanId, name or kind"
    return value


def slug(text: Any) -> str:
    """"Weather agent!" -> "weather-agent": a file name part."""
    result = re.sub(r"[^a-z0-9]+", "-", (text if isinstance(text, str) else "").lower()).strip("-")
    result = result[:60].rstrip("-")
    return result or "trace"


def _tokens(span: dict[str, Any]) -> str:
    usage = span.get("usage")
    usage = usage if isinstance(usage, dict) else {}
    tokens_in, tokens_out = usage.get("inputTokens"), usage.get("outputTokens")
    if not _is_number(tokens_in) and not _is_number(tokens_out):
        return ""
    shown_in = js_number(tokens_in) if _is_number(tokens_in) else "?"
    shown_out = js_number(tokens_out) if _is_number(tokens_out) else "?"
    return f"  {shown_in} in / {shown_out} out tokens"


def render_tree(cassette: dict[str, Any]) -> list[str]:
    """The cassette as a tree, one span a line: kind, name, status, tokens. ASCII only, so it reads the same in
    every console."""
    trace, spans = cassette["trace"], cassette["spans"]
    ids = {span["spanId"] for span in spans}
    children: dict[str | None, list[dict[str, Any]]] = {}
    for span in spans:
        # A span whose parent is not in the cassette shows at the top.
        parent = span.get("parentSpanId")
        key = parent if isinstance(parent, str) and parent in ids else None
        children.setdefault(key, []).append(span)

    duration_ms = trace.get("durationMs", UNDEFINED)
    duration = "" if duration_ms is None else f"  {js_text(duration_ms)} ms"
    name = trace.get("name")
    status = trace.get("status")
    count = trace.get("spanCount", UNDEFINED)
    lines = [
        f"Trace {trace['traceId']}  {'(no root)' if name is None else js_text(name)}  "
        f"{'?' if status is None else js_text(status)}  {js_text(count)} span{'' if count == 1 else 's'}{duration}"
    ]

    def visit(span: dict[str, Any], prefix: str, last: bool) -> None:
        model = span.get("model")
        shown_model = f" ({model})" if isinstance(model, str) and model != "" else ""
        lines.append(
            f"{prefix}{'`- ' if last else '|- '}{span['kind']}  {span['name']}{shown_model}  "
            f"{js_text(span.get('status', UNDEFINED))}{_tokens(span)}"
        )
        kids = children.get(span["spanId"], [])
        for index, child in enumerate(kids):
            visit(child, f"{prefix}{'   ' if last else '|  '}", index == len(kids) - 1)

    roots = children.get(None, [])
    for index, root in enumerate(roots):
        visit(root, "", index == len(roots) - 1)
    return lines


# -- arguments, as Node's parseArgs reads them (strict) ------------------------------------------------------------


def parse_args(args: Sequence[str], options: Mapping[str, str]) -> tuple[dict[str, str], list[str]]:
    """`options` maps a long string option to its short letter. Returns the values and the positionals; raises
    CliError (exit 2) with parseArgs' message for an unknown option or a missing value."""
    shorts = {short: long for long, short in options.items()}
    values: dict[str, str] = {}
    positionals: list[str] = []

    def describe(long: str) -> str:
        return f"-{options[long]}, --{long} <value>"

    def unknown(arg: str) -> CliError:
        return CliError(
            f"Unknown option '{arg}'. To specify a positional argument starting with a '-', place it at the end of "
            f'the command after \'--\', as in \'-- "{arg}"', USAGE
        )

    def take(long: str, index: int, shown: str) -> str:
        if index >= len(args):
            raise CliError(f"Option '{describe(long)}' argument missing", USAGE)
        value = args[index]
        if value.startswith("-"):
            raise CliError(
                f"Option '{shown}' argument is ambiguous.\nDid you forget to specify the option argument for "
                f"'{shown}'?\nTo specify an option argument starting with a dash use '--{long}=-XYZ' or "
                f"'-{options[long]}-XYZ'.", USAGE
            )
        return value

    index = 0
    while index < len(args):
        arg = args[index]
        if arg == "--":
            positionals.extend(args[index + 1:])
            break
        if arg.startswith("--"):
            long, has_value, inline = arg[2:].partition("=")
            if long not in options:
                raise unknown(f"--{long}")
            if has_value:
                values[long] = inline
            else:
                index += 1
                values[long] = take(long, index, arg)
        elif arg.startswith("-") and arg != "-":
            letter = arg[1]
            if letter not in shorts:
                raise unknown(f"-{letter}")
            long = shorts[letter]
            if len(arg) > 2:
                values[long] = arg[2:]
            else:
                index += 1
                values[long] = take(long, index, arg)
        else:
            positionals.append(arg)
        index += 1
    return values, positionals


# -- the commands --------------------------------------------------------------------------------------------------


def _server_error(body: Any, key: str) -> str | None:
    error = body.get("error") if isinstance(body, dict) else None
    value = error.get(key) if isinstance(error, dict) else None
    return value if isinstance(value, str) else None


def pull(args: Sequence[str], env: Mapping[str, str], fetch: Fetch) -> str:
    values, positionals = parse_args(args, {"output": "o"})
    if len(positionals) != 1:
        raise CliError(f"pull takes one trace id: {PROG} pull <traceId> [-o <file>]", USAGE)
    trace_id = positionals[0].lower()
    if not TRACE_ID.match(trace_id):
        raise CliError(f"{_js_string(positionals[0])} is not a trace id (32 hex characters)", USAGE)
    api_key = (env.get("AGENTTRACE_API_KEY") or "").strip()
    if not api_key:
        raise CliError("AGENTTRACE_API_KEY is not set. Create a key with npm run keys:create and set it.", USAGE)
    base_url = ((env.get("AGENTTRACE_BASE_URL") or "").strip() or DEFAULT_BASE_URL).rstrip("/")

    try:
        status, text = fetch(
            f"{base_url}/v1/traces/{trace_id}/cassette",
            {"Authorization": f"Bearer {api_key}", "Accept": "application/json"},
        )
    except (urllib.error.URLError, OSError, ValueError) as error:
        reason = getattr(error, "reason", error)
        raise CliError(
            f"Could not reach the AgentTrace server at {base_url}: {reason}. Is it running? (AGENTTRACE_BASE_URL)",
            FAILED,
        ) from None
    try:
        body: Any = parse_json(text)
    except ValueError:
        body = UNDEFINED
    if not 200 <= status < 300:
        message = _server_error(body, "message")
        if status == 401:
            raise CliError(
                f"The server refused the API key (401). Check AGENTTRACE_API_KEY.{f' {message}' if message else ''}",
                FAILED,
            )
        if status == 404:
            raise CliError(f"Trace {trace_id} was not found (404) in this key's project.", FAILED)
        if status == 409:
            code = _server_error(body, "code")
            raise CliError(
                f"Trace {trace_id} cannot be downloaded as a cassette (409{f' {code}' if code else ''}): "
                f"{message or 'the server gave no reason'}",
                FAILED,
            )
        raise CliError(f"The server answered {status}{f': {message}' if message else ''}", FAILED)
    cassette = read_cassette(body)
    if isinstance(cassette, str):
        raise CliError(f"The server's answer is not a cassette: {cassette}", FAILED)

    output = values.get("output")
    file = output if output is not None else os.path.join(
        ".agenttrace", "cassettes", f"{slug(cassette['trace'].get('name'))}-{trace_id[:8]}.cassette.json"
    )
    try:
        os.makedirs(os.path.dirname(os.path.abspath(file)), exist_ok=True)
        with open(file, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(js_stringify(body) + "\n")
    except (OSError, ValueError) as error:
        raise CliError(f"Could not write {file}: {error}", FAILED) from None
    count = len(cassette["spans"])
    return f"Saved trace {trace_id} ({count} span{'' if count == 1 else 's'}) to {file}"


def inspect(args: Sequence[str]) -> str:
    _values, positionals = parse_args(args, {})
    if len(positionals) != 1:
        raise CliError(f"inspect takes one file: {PROG} inspect <file>", USAGE)
    file = positionals[0]
    try:
        with open(file, encoding="utf-8") as handle:
            text = handle.read()
    except (OSError, ValueError) as error:
        raise CliError(f"Could not read {file}: {error}", FAILED) from None
    try:
        value = parse_json(text)
    except ValueError as error:
        raise CliError(f"{file} is not JSON: {error}", FAILED) from None
    cassette = read_cassette(value)
    if isinstance(cassette, str):
        raise CliError(f"{file}: {cassette}", FAILED)
    return "\n".join(render_tree(cassette))


def _show(text: str) -> str:
    # A lone surrogate (JSON allows one) prints as U+FFFD, as Node prints it; UTF-8 cannot encode it.
    return _LONE_SURROGATE.sub("\ufffd", text)


def main(
    argv: Sequence[str] | None = None,
    env: Mapping[str, str] | None = None,
    fetch: Fetch | None = None,
) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    env = os.environ if env is None else env
    command, rest = (argv[0], argv[1:]) if argv else (None, [])
    try:
        if command in (None, "--help", "-h", "help"):
            sys.stdout.write(HELP)
            return USAGE if command is None else OK
        if command in ("--version", "-v"):
            sys.stdout.write(f"{SDK_VERSION}\n")
            return OK
        if command == "pull":
            print(_show(pull(rest, env, fetch or urllib_cassette_fetch)))
            return OK
        if command == "inspect":
            print(_show(inspect(rest)))
            return OK
        raise CliError(f"Unknown command {_js_string(command)}. Run {PROG} --help.", USAGE)
    except CliError as error:
        print(_show(f"agenttrace: {error}"), file=sys.stderr)
        return error.exit_code
    except Exception as error:  # a bug, or something no message above foresaw
        print(_show(f"agenttrace: {error}"), file=sys.stderr)
        return FAILED
