"""One replay: the recorded trace, indexed for matching, and what happened.

A port of packages/sdk/src/replay/session.ts. Pure: no I/O. The tracer asks
it about each span as the span starts. With no replay point (a full replay)
every recorded span but the root is "before" the point: each llm, tool and
retrieval call is served, and nothing runs live but agent and function code.
"""

from __future__ import annotations

import copy
from dataclasses import asdict, dataclass, field
from typing import Any

from ._attributes import (
    OUTPUT_SOURCE_ATTRIBUTE,
    REPLAY_DIVERGENCE_ATTRIBUTE,
    REPLAY_FROM_SPAN_ATTRIBUTE,
    REPLAY_MODE_ATTRIBUTE,
    REPLAY_SOURCE_SPAN_ATTRIBUTE,
    REPLAY_SOURCE_TRACE_ATTRIBUTE,
    TRUNCATED_FIELDS_ATTRIBUTE,
)
from ._json import canonical_sha256
from ._serialize import TRUNCATED_KEY, TRUNCATED_SHA256_KEY, UNDEFINED, legacy_binary_value, to_json_value

CACHED_KINDS = frozenset({"llm", "tool", "retrieval"})
MAX_LISTED_SPANS = 20
ABSENT = "absent"


# -- public types --------------------------------------------------------------


@dataclass
class Divergence:
    """Where the replay did not follow the recording."""

    #: input_mismatch, unexpected_call, name_mismatch, unexpected_trace, missing_call or replay_point_not_reached.
    kind: str
    #: The span's name: the call that diverged, or the recorded one that is missing.
    name: str
    span_kind: str
    #: "before", "point" or "after" the replay point.
    region: str
    message: str
    span_id: str | None = None
    source_span_id: str | None = None


@dataclass
class ReplayStep:
    span_id: str
    parent_span_id: str | None
    source_span_id: str | None
    name: str
    kind: str
    #: "cached" (served, its function not called), "live" or "blocked".
    mode: str
    status: str | None = None
    duration_ms: float | None = None


@dataclass
class Outcome:
    """What a function returned (ok) or raised."""

    ok: bool
    value: Any = None
    error: BaseException | None = None

    def unwrap(self) -> Any:
        if not self.ok and self.error is not None:
            raise self.error
        return self.value


@dataclass
class ReplayResult:
    #: The replay trace: the first root span the function started; all zeros if none.
    trace_id: str
    source_trace_id: str
    #: None for a full replay.
    from_span_id: str | None
    outcome: Outcome
    reached_replay_point: bool
    #: False when some call was matched by kind and name alone, its input not compared.
    inputs_verified: bool
    divergences: list[Divergence]
    calls: dict[str, int]
    steps: list[ReplayStep]

    def to_json(self) -> dict[str, Any]:
        """The result as plain JSON (for a report file)."""
        outcome: dict[str, Any] = {"ok": self.outcome.ok}
        if self.outcome.ok:
            outcome["value"] = to_json_value(self.outcome.value)
            if outcome["value"] is UNDEFINED:
                del outcome["value"]
        else:
            error = self.outcome.error
            outcome["error"] = {"type": type(error).__name__, "message": str(error)}
        return {
            "traceId": self.trace_id,
            "sourceTraceId": self.source_trace_id,
            "fromSpanId": self.from_span_id,
            "outcome": outcome,
            "reachedReplayPoint": self.reached_replay_point,
            "inputsVerified": self.inputs_verified,
            "divergences": [_camel(asdict(d)) for d in self.divergences],
            "calls": dict(self.calls),
            "steps": [_camel(asdict(s)) for s in self.steps],
        }


def _camel(record: dict[str, Any]) -> dict[str, Any]:
    out = {}
    for key, value in record.items():
        head, *rest = key.split("_")
        out[head + "".join(part.title() for part in rest)] = value
    return out


@dataclass
class RecordResult:
    """What at.record returns: the run as a cassette (None if it started no trace)."""

    cassette: dict[str, Any] | None
    #: The recorded trace; all zeros if the function started none.
    trace_id: str
    outcome: Outcome


class ReplaySetupError(Exception):
    """at.replay could not start: raised before the replayed function runs. `code` says why:
    no_server, cassette_not_found, unauthorized, invalid_cassette, invalid_options,
    span_not_found, not_replayable or nested_replay."""

    def __init__(self, code: str, message: str, span_ids: list[str] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.span_ids = list(span_ids or [])


class ReplayDivergenceError(Exception):
    """Raised at a call that differs from the recording (on_divergence="error", the default)."""

    def __init__(self, divergence: Divergence) -> None:
        super().__init__(divergence.message)
        self.divergence = divergence


class ReplayBlockedError(Exception):
    """Raised at a tool call that would run live with a new input, when the tool is not in
    live_tools: running it could repeat a side effect the recording already made."""

    def __init__(self, tool_name: str) -> None:
        super().__init__(f"tool {tool_name} would run live with new input; add it to live_tools to allow")
        self.tool_name = tool_name


class RecordedCallError(Exception):
    """A call that failed in the recording, raised again by a replay. Its class is named after
    the recorded error type; catch it by that name, or as RecordedCallError."""

    agenttrace_replayed = True

    def __init__(self, message: str, recorded_type: str, recorded_stack: str | None) -> None:
        super().__init__(message)
        self.recorded_type = recorded_type
        self.recorded_stack = recorded_stack


def replayed_error(recorded: dict[str, Any] | None) -> RecordedCallError:
    recorded = recorded or {}
    name = recorded.get("type") if isinstance(recorded.get("type"), str) else "Error"
    message = recorded.get("message") if isinstance(recorded.get("message"), str) else "The recorded call failed"
    error_class = type(name, (RecordedCallError,), {})
    return error_class(message, name, recorded.get("stack"))


# -- the session ---------------------------------------------------------------


class SourceNode:
    __slots__ = ("by_hash", "children", "consumed", "groups", "hash", "parent", "ran", "span")

    def __init__(self, span: dict[str, Any], parent: SourceNode | None) -> None:
        self.span = span
        self.parent = parent
        self.children: list[SourceNode] = []
        #: Children by (kind, name): [nodes, next index, by-hash index].
        self.groups: dict[tuple[str, str], list[Any]] = {}
        self.consumed = False
        self.ran = False
        self.hash: Any = UNDEFINED
        self.by_hash: Any = None


@dataclass
class SpanReplay:
    session: ReplaySession
    source: SourceNode | None
    #: "run", "serve" or "throw".
    action: str
    mode: str
    error: BaseException | None
    step: ReplayStep = field(repr=False)


def _first_unconsumed(bucket: list[Any]) -> SourceNode | None:
    nodes, _ = bucket[0], bucket[1]
    while bucket[1] < len(nodes):
        node = nodes[bucket[1]]
        if not node.consumed:
            return node
        bucket[1] += 1
    return None


def _is_marker(value: Any) -> bool:
    return isinstance(value, dict) and value.get(TRUNCATED_KEY) is True


def live_input_hash(input: tuple[Any] | None) -> str:
    """The hash of a live call's input, computed exactly as the recorder serializes it."""
    return live_input_hashes(input)[0]


def live_input_hashes(input: tuple[Any] | None) -> tuple[str, str | None]:
    """live_input_hash, and the hash of the input as a recording from before binary hashes holds it.

    The second is None when the input has no binary data. A recorded input equal to either is the
    same input, so an old recording still matches, its binaries compared by length only.
    """
    if input is None:
        return ABSENT, None
    value = to_json_value(input[0])
    if value is UNDEFINED:
        return ABSENT, None
    legacy = legacy_binary_value(value)
    return canonical_sha256(value), None if legacy is UNDEFINED else canonical_sha256(legacy)


class ReplaySession:
    def __init__(
        self,
        cassette: dict[str, Any],
        from_span_id: str | None,
        live_tools: Any,
        on_divergence: str,
        capture_content: bool,
    ) -> None:
        self.cassette = cassette
        self.live_tools = live_tools
        self.on_divergence = on_divergence
        self.inputs_verified = capture_content
        self.capture_content = capture_content
        spans = sorted(cassette["spans"], key=lambda span: span["sequence"])
        self.content_captured = any("input" in span or "output" in span for span in spans)
        by_id = {span["spanId"]: span for span in spans}
        children_of: dict[str | None, list[dict[str, Any]]] = {}
        for span in spans:
            parent_id = span.get("parentSpanId")
            key = parent_id if parent_id is not None and parent_id in by_id else None
            if parent_id is not None and key is None:
                continue  # An orphan: its parent never arrived.
            children_of.setdefault(key, []).append(span)
        roots = children_of.get(None, [])
        if not roots:
            raise ReplaySetupError("invalid_cassette", "Invalid cassette: no root span")
        self.nodes: list[SourceNode] = []
        node_by_id: dict[str, SourceNode] = {}

        def build(span: dict[str, Any], parent: SourceNode | None) -> SourceNode:
            node = SourceNode(span, parent)
            node_by_id[span["spanId"]] = node
            self.nodes.append(node)
            stack = [(node, children_of.get(span["spanId"], []))]
            while stack:
                current, children = stack.pop()
                for child in children:
                    if child["spanId"] in node_by_id:
                        continue
                    child_node = SourceNode(child, current)
                    node_by_id[child["spanId"]] = child_node
                    self.nodes.append(child_node)
                    current.children.append(child_node)
                    group = current.groups.setdefault((child["kind"], child["name"]), [[], 0, None])
                    group[0].append(child_node)
                    stack.append((child_node, children_of.get(child["spanId"], [])))
            return node

        self.root = build(roots[0], None)
        self.nodes.sort(key=lambda node: node.span["sequence"])
        self.point: SourceNode | None = None
        self.point_ancestors: set[int] = set()
        if from_span_id is not None:
            if from_span_id not in by_id:
                raise ReplaySetupError(
                    "span_not_found",
                    f"The recording of trace {cassette['trace']['traceId']} has no span {from_span_id!r} "
                    "to replay from",
                )
            point = node_by_id.get(from_span_id)
            if point is None:
                raise ReplaySetupError(
                    "not_replayable",
                    f"Span {from_span_id} is not under the trace's root span (its parent never arrived), "
                    "so replay cannot reach it",
                    [from_span_id],
                )
            self.point = point
            ancestor = point.parent
            while ancestor is not None:
                self.point_ancestors.add(id(ancestor))
                ancestor = ancestor.parent
        self.root_claimed = False
        self.replay_trace_id: str | None = None
        self.point_started = False
        self.finished = False
        self.divergences: list[Divergence] = []
        self.steps: list[ReplayStep] = []
        self._check_needed_recordings()

    # -- regions and recordings --

    def _region(self, node: SourceNode) -> str:
        if self.point is None:
            return "ancestor" if node is self.root else "before"
        if node is self.point:
            return "point"
        if id(node) in self.point_ancestors:
            return "ancestor"
        return "before" if node.span["sequence"] < self.point.span["sequence"] else "after"

    def _has_served_ancestor(self, node: SourceNode) -> bool:
        ancestor = node.parent
        while ancestor is not None:
            if self._region(ancestor) == "before" and ancestor.span["kind"] in CACHED_KINDS:
                return True
            ancestor = ancestor.parent
        return False

    def _unservable_reason(self, node: SourceNode) -> str | None:
        span = node.span
        attributes = span.get("attributes") or {}
        if attributes.get(OUTPUT_SOURCE_ATTRIBUTE) == "set_output":
            return "its output was set with span.set_output(), so what the caller received was not recorded"
        if span["status"] == "error":
            return None
        if "output" in span:
            truncated = attributes.get(TRUNCATED_FIELDS_ATTRIBUTE)
            if _is_marker(span["output"]) or (isinstance(truncated, list) and "output" in truncated):
                return "its output was cut by max_payload_bytes"
            return None
        return None if self.content_captured else "it was recorded with capture_content=False"

    def _check_needed_recordings(self) -> None:
        unusable = []
        for node in self.nodes:
            if self._region(node) != "before" or node.span["kind"] not in CACHED_KINDS:
                continue
            if self._has_served_ancestor(node):
                continue
            reason = self._unservable_reason(node)
            if reason is not None:
                unusable.append((node, reason))
        if unusable:
            listed = "; ".join(
                f"{node.span['kind']} {node.span['name']!r} ({node.span['spanId']}): {reason}"
                for node, reason in unusable[:MAX_LISTED_SPANS]
            )
            more = f"; and {len(unusable) - MAX_LISTED_SPANS} more" if len(unusable) > MAX_LISTED_SPANS else ""
            noun = "call" if len(unusable) == 1 else "calls"
            raise ReplaySetupError(
                "not_replayable",
                f"{len(unusable)} recorded {noun} before the replay point cannot be served: {listed}{more}",
                [node.span["spanId"] for node, _ in unusable[:MAX_LISTED_SPANS]],
            )

    # -- matching --

    def _source_hash(self, node: SourceNode) -> str | None:
        if node.hash is not UNDEFINED:
            return node.hash
        span = node.span
        if "input" not in span:
            value = ABSENT if self.content_captured else None
        elif _is_marker(span["input"]):
            sha = span["input"].get(TRUNCATED_SHA256_KEY)
            value = sha if isinstance(sha, str) else None
        else:
            value = canonical_sha256(span["input"])
        node.hash = value
        return value

    def _by_hash(self, group: list[Any]) -> dict[str, list[Any]]:
        if group[2] is None:
            index: dict[str, list[Any]] = {}
            for node in group[0]:
                value = self._source_hash(node)
                if value is not None:
                    index.setdefault(value, [[], 0])[0].append(node)
            group[2] = index
        return group[2]

    def _match(
        self, parent: SourceNode, kind: str, name: str, live_hash: str | None, legacy_hash: str | None = None
    ) -> tuple[SourceNode, str] | None:
        group = parent.groups.get((kind, name))
        if group is None:
            return None
        for hash_ in (live_hash, legacy_hash):
            if hash_ is not None:
                bucket = self._by_hash(group).get(hash_)
                equal = _first_unconsumed(bucket) if bucket is not None else None
                if equal is not None:
                    return equal, "equal"
        node = _first_unconsumed(group)
        if node is None:
            return None
        if live_hash is None or self._source_hash(node) is None:
            return node, "unverified"
        return node, "mismatch"

    def served_outcome(self, node: SourceNode) -> tuple[bool, Any]:
        """(True, value) or (False, error) for a served call."""
        span = node.span
        if span["status"] == "error":
            return False, replayed_error(span.get("error"))
        return True, copy.deepcopy(span["output"]) if "output" in span else None

    def claim_root(self, name: str, trace_id: str) -> bool:
        if not self.root_claimed:
            self.root_claimed = True
            self.replay_trace_id = trace_id
            return True
        self._add_divergence(Divergence(
            kind="unexpected_trace", name=name, span_kind="agent",
            region="after" if self.point_started else "before",
            message=f"A second trace, {name!r}, started inside the replayed function; it is recorded as a normal trace",
        ))
        return False

    def _add_divergence(self, divergence: Divergence) -> None:
        if not self.finished:
            self.divergences.append(divergence)

    # -- deciding --

    def attach(self, span: Any, parent: Any, request: Any) -> SpanReplay:
        """Decides what a span of the replay does and records the replay attributes on it."""
        from ._tracer import span_name_text

        name = span_name_text(request.name)
        kind = request.kind
        parent_replay = parent.replay if parent is not None else None
        live_hash, legacy_hash = live_input_hashes(request.input) if self.capture_content else (None, None)
        source: SourceNode | None = None
        divergence: tuple[str, str] | None = None
        comparison: str | None = None

        def describe(node: SourceNode) -> str:
            return f"{node.span['kind']} {node.span['name']!r} ({node.span['spanId']})"

        if parent is None:
            source = self.root
            if name != self.root.span["name"]:
                divergence = (
                    "name_mismatch",
                    f"The replay's root is {name!r}, the recording's is {self.root.span['name']!r}",
                )
            elif live_hash is None:
                comparison = "unverified"
            else:
                recorded = self._source_hash(self.root)
                comparison = (
                    "unverified" if recorded is None
                    else "equal" if recorded in (live_hash, legacy_hash)
                    else "mismatch"
                )
        elif parent_replay is not None and parent_replay.source is not None and parent_replay.action == "run":
            found = self._match(parent_replay.source, kind, name, live_hash, legacy_hash)
            if found is not None:
                source, comparison = found
            elif not self.point_started:
                divergence = (
                    "unexpected_call",
                    f"{kind} {name!r} has no recorded counterpart under {describe(parent_replay.source)}",
                )
        if comparison == "unverified":
            self.inputs_verified = False
        elif comparison == "mismatch" and source is not None:
            divergence = ("input_mismatch", f"{kind} {name!r} has another input than the recorded {describe(source)}")
        verified_equal = comparison == "equal"
        if source is not None:
            source.consumed = True
        # When it happened, not where the matched span was recorded (as the TypeScript SDK does).
        divergence_region = (
            "point" if source is not None and source is self.point else "after" if self.point_started else "before"
        )
        region = self._region(source) if source is not None else None
        if region == "point":
            self.point_started = True
        action, mode, blocked_tool = self._decide(request, kind, name, source, region, divergence is not None,
                                                  verified_equal)
        if source is not None:
            source.ran = action == "run"
        step = ReplayStep(
            span_id=span.span_id,
            parent_span_id=parent.span_id if parent is not None else None,
            source_span_id=source.span["spanId"] if source is not None else None,
            name=name,
            kind=kind,
            mode=mode,
        )
        if not self.finished:
            self.steps.append(step)
        error: BaseException | None = None
        if divergence is not None:
            recorded_divergence = Divergence(
                kind=divergence[0], name=name, span_kind=kind, region=divergence_region,
                message=divergence[1], span_id=span.span_id,
                source_span_id=source.span["spanId"] if source is not None else None,
            )
            self._add_divergence(recorded_divergence)
            span.set_sdk_attribute(REPLAY_DIVERGENCE_ATTRIBUTE, divergence[0])
            if action == "throw" and blocked_tool is None:
                error = ReplayDivergenceError(recorded_divergence)
        if blocked_tool is not None:
            error = ReplayBlockedError(blocked_tool)
        span.set_sdk_attribute(REPLAY_MODE_ATTRIBUTE, mode)
        if source is not None:
            span.set_sdk_attribute(REPLAY_SOURCE_SPAN_ATTRIBUTE, source.span["spanId"])
        if parent is None:
            span.set_sdk_attribute(REPLAY_SOURCE_TRACE_ATTRIBUTE, self.cassette["trace"]["traceId"])
            if self.point is not None:
                span.set_sdk_attribute(REPLAY_FROM_SPAN_ATTRIBUTE, self.point.span["spanId"])
        return SpanReplay(self, source, action, mode, error, step)

    def _decide(
        self, request: Any, kind: str, name: str, source: SourceNode | None, region: str | None, diverged: bool,
        verified_equal: bool,
    ) -> tuple[str, str, str | None]:
        if region == "point":
            return "run", "live", None
        if diverged and self.on_divergence == "error" and not self.point_started:
            return "throw", "blocked", None
        if region == "ancestor":
            return "run", "live", None
        choice = request.replay
        if not diverged and region == "before":
            cache = choice == "cache" or (choice != "rerun" and kind in CACHED_KINDS)
            if not cache:
                return "run", "live", None
            if source is not None and request.can_serve and self._unservable_reason(source) is None:
                return "serve", "cached", None
        if kind != "tool" or choice == "rerun":
            return "run", "live", None
        if self.live_tools == "all" or name in self.live_tools:
            return "run", "live", None
        if source is not None and verified_equal and request.can_serve and self._unservable_reason(source) is None:
            return "serve", "cached", None
        return "throw", "blocked", name

    def on_span_end(self, replay: SpanReplay, status: str, duration_ms: float) -> None:
        replay.step.status = status
        replay.step.duration_ms = duration_ms

    def finish(self, outcome: Outcome, zero_trace_id: str) -> ReplayResult:
        if not self.finished:
            for node in self.nodes:
                if node.consumed or node is self.point:
                    continue
                parent = node.parent
                expected = (not self.root_claimed) if parent is None else (parent.consumed and parent.ran)
                if expected:
                    self.divergences.append(Divergence(
                        kind="missing_call", name=node.span["name"], span_kind=node.span["kind"],
                        # Never made, so placed where it was recorded.
                        region="after" if self._region(node) == "after" else "before",
                        source_span_id=node.span["spanId"],
                        message=f"The recorded {node.span['kind']} {node.span['name']!r} ({node.span['spanId']}) "
                        "was not called in the replay",
                    ))
            if self.point is not None and not self.point_started:
                point = self.point.span
                self.divergences.append(Divergence(
                    kind="replay_point_not_reached", name=point["name"], span_kind=point["kind"], region="point",
                    source_span_id=point["spanId"],
                    message=f"The replay never reached {point['kind']} {point['name']!r} ({point['spanId']})",
                ))
            self.finished = True
        calls = {"cached": 0, "live": 0, "blocked": 0}
        for step in self.steps:
            calls[step.mode] += 1
        return ReplayResult(
            trace_id=self.replay_trace_id or zero_trace_id,
            source_trace_id=self.cassette["trace"]["traceId"],
            from_span_id=self.point.span["spanId"] if self.point is not None else None,
            outcome=outcome,
            reached_replay_point=self.point_started,
            inputs_verified=self.inputs_verified,
            divergences=list(self.divergences),
            calls=calls,
            steps=[copy.copy(step) for step in self.steps],
        )
