import {
  OUTPUT_SOURCE_ATTRIBUTE,
  REPLAY_DIVERGENCE_ATTRIBUTE,
  REPLAY_FROM_SPAN_ATTRIBUTE,
  REPLAY_MODE_ATTRIBUTE,
  REPLAY_SOURCE_SPAN_ATTRIBUTE,
  REPLAY_SOURCE_TRACE_ATTRIBUTE,
  TRUNCATED_FIELDS_ATTRIBUTE,
} from "../attributes";
import { canonicalSha256 } from "../canonical";
import { legacyBinaryValue, TRUNCATED_KEY, TRUNCATED_SHA256_KEY, toJsonValue } from "../serialize";
import type { JsonValue, SpanKind, SpanStatus } from "../types";
import { isSpanId } from "./cassette";
import { ReplayBlockedError, ReplayDivergenceError, ReplaySetupError } from "./errors";
import type {
  Cassette,
  CassetteSpan,
  ReplayDivergence,
  ReplayDivergenceKind,
  ReplayDivergenceRegion,
  ReplayMode,
  ReplayResult,
  ReplayStep,
} from "./types";

/** Kinds whose recorded result is served before the replay point. */
const CACHED_KINDS: ReadonlySet<SpanKind> = new Set<SpanKind>(["llm", "tool", "retrieval"]);
/** Span ids listed in a not_replayable error, at most. */
const MAX_LISTED_SPANS = 20;
/** The hash of "no input": the call had none, and none was recorded. */
const ABSENT = "absent";

/** What a span asks of replay as it starts. */
export interface ReplayCall {
  /** The span's name as it is recorded (cut and defaulted like the exporter does). */
  name: string;
  kind: SpanKind;
  input: { value: unknown } | undefined;
  /** SpanOptions.replay / WrapOptions.replay. */
  replay: "cache" | "rerun" | undefined;
  /** Whether the caller can serve a recorded result without calling the function. */
  canServe: boolean;
}

/** What to do with a span of the replay trace. */
export type ReplayAction = "run" | "serve" | "throw";

/** A span's place in a replay, kept on the RecordingSpan. */
export interface SpanReplay {
  readonly session: ReplaySession;
  readonly source: SourceNode | undefined;
  readonly action: ReplayAction;
  readonly mode: ReplayMode;
  /** For "throw": the error to throw at the call. */
  readonly error: Error | undefined;
  readonly step: ReplayStep;
}

/** Where the SDK writes a span's replay attributes. */
export interface ReplayAttributeSink {
  setSdkAttribute(key: string, value: JsonValue): void;
}

interface Group {
  readonly nodes: SourceNode[];
  /** Index of the first node that may still be unconsumed. */
  next: number;
  /** Built on the first lookup by hash: nodes by input hash, in sequence order. */
  byHash: Map<string, { nodes: SourceNode[]; next: number }> | undefined;
}

/** A recorded span, with what replay has done with it. */
export interface SourceNode {
  readonly span: CassetteSpan;
  readonly parent: SourceNode | undefined;
  readonly children: SourceNode[];
  /** Children by kind and name. */
  readonly groups: Map<string, Group>;
  /** Matched to a span of the replay. */
  consumed: boolean;
  /** Its replay counterpart called the function, so its children were expected. */
  ran: boolean;
  /** Input hash: undefined until computed; null when it cannot be checked. */
  hash: string | null | undefined;
}

type Region = "point" | "ancestor" | "before" | "after";

function groupKey(kind: SpanKind, name: string): string {
  return `${kind}\u0000${name}`;
}

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function isTruncationMarker(value: JsonValue | undefined): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value) && value[TRUNCATED_KEY] === true;
}

function firstUnconsumed(list: { nodes: SourceNode[]; next: number }): SourceNode | undefined {
  while (list.next < list.nodes.length) {
    const node = list.nodes[list.next];
    if (node !== undefined && !node.consumed) {
      return node;
    }
    list.next += 1;
  }
  return undefined;
}

/**
 * The hash of a live call's input, computed exactly as the recorder
 * serializes it: the same conversion (sanitized text, cycles, Maps, Dates
 * and so on), then SHA-256 of the canonical JSON. A recorded value cut by
 * the size limit carries the same hash of its whole value in its marker.
 */
export function liveInputHash(input: { value: unknown } | undefined): string {
  return liveInputHashes(input).hash;
}

/**
 * liveInputHash, and `legacy`: the hash of the input as a recording from
 * before binary hashes holds it ("[Binary N bytes]"), when the input has
 * binary data. A recorded input equal to either is the same input, so an
 * old recording still matches, its binaries compared by length only.
 */
export function liveInputHashes(input: { value: unknown } | undefined): { hash: string; legacy: string | undefined } {
  if (input === undefined) {
    return { hash: ABSENT, legacy: undefined };
  }
  const value = toJsonValue(input.value);
  if (value === undefined) {
    return { hash: ABSENT, legacy: undefined };
  }
  const legacy = legacyBinaryValue(value);
  return { hash: canonicalSha256(value), legacy: legacy === undefined ? undefined : canonicalSha256(legacy) };
}

/**
 * Rebuilds the error a recorded span ended with, to throw it again: its
 * name, message and stack as recorded, marked agenttraceReplayed. It is a
 * plain Error, so instanceof checks on the original class do not hold.
 */
export function replayedError(recorded: CassetteSpan["error"]): Error {
  const error = new Error(recorded?.message ?? "The recorded call failed");
  error.name = recorded?.type ?? "Error";
  error.stack = recorded?.stack ?? `${error.name}: ${error.message}`;
  Object.defineProperty(error, "agenttraceReplayed", { value: true, enumerable: true });
  return error;
}

export interface SessionSettings {
  liveTools: "all" | ReadonlySet<string>;
  onDivergence: "error" | "live";
  /** The replaying SDK's captureContent: off means inputs are not compared. */
  captureContent: boolean;
}

/**
 * One at.replay: the recorded trace, indexed for matching, and everything
 * decided while the replayed function runs. Pure: no I/O, no timers; the
 * tracer asks it about each span as the span starts.
 */
export class ReplaySession {
  readonly cassette: Cassette;
  /** The replay point; undefined in a full replay, where every call is "before". */
  readonly point: SourceNode | undefined;
  private readonly root: SourceNode;
  private readonly nodes: SourceNode[] = [];
  private readonly pointAncestors = new Set<SourceNode>();
  /** Whether the recording holds any input or output: false when it was made with captureContent off. */
  private readonly contentCaptured: boolean;

  private rootClaimed = false;
  private replayTraceId: string | undefined;
  private pointStarted = false;
  private inputsVerified: boolean;
  private finished = false;
  private readonly divergences: ReplayDivergence[] = [];
  private readonly steps: ReplayStep[] = [];

  constructor(
    cassette: Cassette,
    fromSpanId: string | undefined,
    readonly settings: SessionSettings,
  ) {
    this.cassette = cassette;
    this.inputsVerified = settings.captureContent;
    this.contentCaptured = cassette.spans.some((span) => hasOwn(span, "input") || hasOwn(span, "output"));

    const ordered = [...cassette.spans].sort((a, b) => a.sequence - b.sequence);
    const byId = new Map<string, CassetteSpan>(ordered.map((span) => [span.spanId, span]));
    const nodeById = new Map<string, SourceNode>();
    // Parents before children: walk down from each root, so a span whose
    // parent is missing (or a cycle) is simply never reached.
    const childrenOf = new Map<string | null, CassetteSpan[]>();
    for (const span of ordered) {
      const parentKey = span.parentSpanId !== null && byId.has(span.parentSpanId) ? span.parentSpanId : null;
      if (span.parentSpanId !== null && parentKey === null) {
        continue; // An orphan: its parent never arrived.
      }
      const list = childrenOf.get(parentKey) ?? [];
      list.push(span);
      childrenOf.set(parentKey, list);
    }
    const roots = childrenOf.get(null) ?? [];
    const firstRoot = roots[0];
    if (firstRoot === undefined) {
      throw new ReplaySetupError("invalid_cassette", "Invalid cassette: no root span");
    }
    const build = (span: CassetteSpan, parent: SourceNode | undefined): SourceNode => {
      const node: SourceNode = {
        span,
        parent,
        children: [],
        groups: new Map(),
        consumed: false,
        ran: false,
        hash: undefined,
      };
      nodeById.set(span.spanId, node);
      this.nodes.push(node);
      for (const child of childrenOf.get(span.spanId) ?? []) {
        if (nodeById.has(child.spanId)) {
          continue;
        }
        const childNode = build(child, node);
        node.children.push(childNode);
        const key = groupKey(child.kind, child.name);
        const group = node.groups.get(key) ?? { nodes: [], next: 0, byHash: undefined };
        group.nodes.push(childNode);
        node.groups.set(key, group);
      }
      return node;
    };
    // Only the first root is replayed; other roots' trees are left alone.
    this.root = build(firstRoot, undefined);
    this.nodes.sort((a, b) => a.span.sequence - b.span.sequence);

    if (fromSpanId === undefined) {
      this.point = undefined;
      this.checkNeededRecordings();
      return;
    }
    if (!isSpanId(fromSpanId) || !byId.has(fromSpanId)) {
      throw new ReplaySetupError(
        "span_not_found",
        `The recording of trace ${cassette.trace.traceId} has no span ${JSON.stringify(fromSpanId)} to replay from`,
      );
    }
    const point = nodeById.get(fromSpanId);
    if (point === undefined) {
      throw new ReplaySetupError(
        "not_replayable",
        `Span ${fromSpanId} is not under the trace's root span (its parent never arrived), so replay cannot reach it`,
        [fromSpanId],
      );
    }
    this.point = point;
    for (let ancestor = point.parent; ancestor !== undefined; ancestor = ancestor.parent) {
      this.pointAncestors.add(ancestor);
    }
    this.checkNeededRecordings();
  }

  /**
   * The spans whose recorded result will be served: cached kinds before the
   * replay point that are not inside another served span. Each needs a
   * whole recorded result, so a replay never fails halfway for want of one.
   */
  private checkNeededRecordings(): void {
    const unusable: Array<{ node: SourceNode; reason: string }> = [];
    for (const node of this.nodes) {
      if (this.region(node) !== "before" || !CACHED_KINDS.has(node.span.kind)) {
        continue;
      }
      if (this.hasServedAncestor(node)) {
        continue;
      }
      const reason = this.unservableReason(node);
      if (reason !== undefined) {
        unusable.push({ node, reason });
      }
    }
    if (unusable.length > 0) {
      const listed = unusable
        .slice(0, MAX_LISTED_SPANS)
        .map(({ node, reason }) => `${node.span.kind} ${JSON.stringify(node.span.name)} (${node.span.spanId}): ${reason}`);
      const more = unusable.length > MAX_LISTED_SPANS ? `; and ${unusable.length - MAX_LISTED_SPANS} more` : "";
      throw new ReplaySetupError(
        "not_replayable",
        `${unusable.length} recorded ${unusable.length === 1 ? "call" : "calls"} before the replay point cannot be ` +
          `served: ${listed.join("; ")}${more}`,
        unusable.slice(0, MAX_LISTED_SPANS).map(({ node }) => node.span.spanId),
      );
    }
  }

  private hasServedAncestor(node: SourceNode): boolean {
    for (let ancestor = node.parent; ancestor !== undefined; ancestor = ancestor.parent) {
      if (this.region(ancestor) === "before" && CACHED_KINDS.has(ancestor.span.kind)) {
        return true;
      }
    }
    return false;
  }

  /** Why the recording cannot stand in for the call, or undefined if it can. */
  private unservableReason(node: SourceNode): string | undefined {
    const { span } = node;
    if (span.attributes[OUTPUT_SOURCE_ATTRIBUTE] === "set_output") {
      return "its output was set with span.setOutput(), so what the caller received was not recorded";
    }
    if (span.status === "error") {
      return undefined; // The recorded error is thrown again.
    }
    if (hasOwn(span, "output")) {
      const truncated = span.attributes[TRUNCATED_FIELDS_ATTRIBUTE];
      if (isTruncationMarker(span.output) || (Array.isArray(truncated) && truncated.includes("output"))) {
        return "its output was cut by maxPayloadBytes";
      }
      return undefined;
    }
    // No output: the function returned undefined, unless nothing was captured.
    return this.contentCaptured ? undefined : "it was recorded with captureContent: false";
  }

  private region(node: SourceNode): Region {
    if (node === this.point) {
      return "point";
    }
    if (this.pointAncestors.has(node)) {
      return "ancestor";
    }
    return this.point === undefined || node.span.sequence < this.point.span.sequence ? "before" : "after";
  }

  /** The recorded input's hash; null when it cannot be compared. */
  private sourceHash(node: SourceNode): string | null {
    if (node.hash !== undefined) {
      return node.hash;
    }
    const { span } = node;
    let hash: string | null;
    if (!hasOwn(span, "input")) {
      // Not recorded: no input, unless the recording captured nothing.
      hash = this.contentCaptured ? ABSENT : null;
    } else if (isTruncationMarker(span.input)) {
      const sha256 = span.input[TRUNCATED_SHA256_KEY];
      hash = typeof sha256 === "string" ? sha256 : null;
    } else {
      hash = canonicalSha256(span.input ?? null);
    }
    node.hash = hash;
    return hash;
  }

  private byHash(group: Group): Map<string, { nodes: SourceNode[]; next: number }> {
    if (group.byHash === undefined) {
      group.byHash = new Map();
      for (const node of group.nodes) {
        const hash = this.sourceHash(node);
        if (hash !== null) {
          const bucket = group.byHash.get(hash) ?? { nodes: [], next: 0 };
          bucket.nodes.push(node);
          group.byHash.set(hash, bucket);
        }
      }
    }
    return group.byHash;
  }

  /**
   * The recorded child of `parent` a call stands for: the first unconsumed
   * one of the same kind and name with an equal input, else the first one
   * of the same kind and name (an input mismatch, never served).
   */
  private match(
    parent: SourceNode,
    call: ReplayCall,
    liveHash: string | undefined,
    legacyHash: string | undefined,
  ): { node: SourceNode; outcome: "equal" | "unverified" | "mismatch" } | undefined {
    const group = parent.groups.get(groupKey(call.kind, call.name));
    if (group === undefined) {
      return undefined;
    }
    for (const hash of [liveHash, legacyHash]) {
      if (hash !== undefined) {
        const bucket = this.byHash(group).get(hash);
        const equal = bucket === undefined ? undefined : firstUnconsumed(bucket);
        if (equal !== undefined) {
          return { node: equal, outcome: "equal" };
        }
      }
    }
    const node = firstUnconsumed(group);
    if (node === undefined) {
      return undefined;
    }
    if (liveHash === undefined || this.sourceHash(node) === null) {
      return { node, outcome: "unverified" };
    }
    return { node, outcome: "mismatch" };
  }

  /** Whether a recorded result can be served in place of the call. */
  private servable(node: SourceNode): boolean {
    return this.unservableReason(node) === undefined;
  }

  /** The value or error a served call settles with. */
  servedOutcome(node: SourceNode): { ok: true; value: unknown } | { ok: false; error: Error } {
    const { span } = node;
    if (span.status === "error") {
      return { ok: false, error: replayedError(span.error) };
    }
    return { ok: true, value: hasOwn(span, "output") ? structuredClone(span.output) : undefined };
  }

  /**
   * Claims the replay's root: the first new trace started inside the
   * replayed function. False if it is already claimed; that trace is then
   * recorded as a normal one, and noted as a divergence.
   */
  claimRoot(name: string, traceId: string | undefined): boolean {
    if (!this.rootClaimed) {
      this.rootClaimed = true;
      this.replayTraceId = traceId;
      return true;
    }
    this.addDivergence({
      kind: "unexpected_trace",
      region: this.pointStarted ? "after" : "before",
      name,
      spanKind: "agent",
      message: `A second trace, ${JSON.stringify(name)}, started inside the replayed function; it is recorded as a normal trace`,
    });
    return false;
  }

  private addDivergence(divergence: ReplayDivergence): void {
    if (!this.finished) {
      this.divergences.push(divergence);
    }
  }

  /**
   * Decides what a span of the replay trace does, records the replay
   * attributes on it, and returns its SpanReplay. `parent` is the replay of
   * its parent span; undefined for the replay's root.
   */
  attach(
    spanId: string,
    parentSpanId: string | undefined,
    call: ReplayCall,
    parent: SpanReplay | undefined,
    sink: ReplayAttributeSink,
  ): SpanReplay {
    const hashes = this.settings.captureContent ? liveInputHashes(call.input) : undefined;
    const liveHash = hashes?.hash;
    const legacyHash = hashes?.legacy;
    let source: SourceNode | undefined;
    let divergence: { kind: ReplayDivergenceKind; message: string } | undefined;
    let comparison: "equal" | "unverified" | "mismatch" | undefined;
    const describe = (node: SourceNode) => `${node.span.kind} ${JSON.stringify(node.span.name)} (${node.span.spanId})`;

    if (parent === undefined) {
      // The replay's root stands for the recorded root.
      source = this.root;
      if (call.name !== this.root.span.name) {
        divergence = {
          kind: "name_mismatch",
          message: `The replay's root is ${JSON.stringify(call.name)}, the recording's is ${JSON.stringify(this.root.span.name)}`,
        };
      } else if (liveHash === undefined) {
        comparison = "unverified";
      } else {
        const hash = this.sourceHash(this.root);
        comparison =
          hash === null ? "unverified" : hash === liveHash || hash === legacyHash ? "equal" : "mismatch";
      }
    } else if (parent.source !== undefined && parent.action === "run") {
      const found = this.match(parent.source, call, liveHash, legacyHash);
      if (found !== undefined) {
        source = found.node;
        comparison = found.outcome;
      } else if (!this.pointStarted) {
        divergence = {
          kind: "unexpected_call",
          message: `${call.kind} ${JSON.stringify(call.name)} has no recorded counterpart under ${describe(parent.source)}`,
        };
      }
    }
    // Under an unmatched span, calls are unmatched too: the divergence was
    // the parent's.

    if (comparison === "unverified") {
      this.inputsVerified = false;
    } else if (comparison === "mismatch" && source !== undefined) {
      divergence = {
        kind: "input_mismatch",
        message: `${call.kind} ${JSON.stringify(call.name)} has another input than the recorded ${describe(source)}`,
      };
    }
    const verifiedEqual = comparison === "equal";

    if (source !== undefined) {
      source.consumed = true;
    }
    // When it happened, not where the matched span was recorded: decided
    // before a replay point that starts now marks the run as past it.
    const divergenceRegion: ReplayDivergenceRegion =
      source !== undefined && source === this.point ? "point" : this.pointStarted ? "after" : "before";
    const region = source === undefined ? undefined : this.region(source);
    if (region === "point") {
      this.pointStarted = true;
    }

    const decided = this.decide(call, source, region, divergence !== undefined, verifiedEqual);
    if (source !== undefined) {
      source.ran = decided.action === "run";
    }

    const step: ReplayStep = {
      spanId,
      parentSpanId: parentSpanId ?? null,
      sourceSpanId: source?.span.spanId ?? null,
      name: call.name,
      kind: call.kind,
      mode: decided.mode,
      status: null,
      durationMs: null,
    };
    if (!this.finished) {
      this.steps.push(step);
    }

    let error: Error | undefined;
    if (divergence !== undefined) {
      const recorded: ReplayDivergence = {
        kind: divergence.kind,
        region: divergenceRegion,
        name: call.name,
        spanKind: call.kind,
        spanId,
        message: divergence.message,
      };
      if (source !== undefined) {
        recorded.sourceSpanId = source.span.spanId;
      }
      this.addDivergence(recorded);
      sink.setSdkAttribute(REPLAY_DIVERGENCE_ATTRIBUTE, divergence.kind);
      if (decided.action === "throw" && decided.blockedTool === undefined) {
        error = new ReplayDivergenceError(recorded);
      }
    }
    if (decided.blockedTool !== undefined) {
      error = new ReplayBlockedError(decided.blockedTool);
    }

    sink.setSdkAttribute(REPLAY_MODE_ATTRIBUTE, decided.mode);
    if (source !== undefined) {
      sink.setSdkAttribute(REPLAY_SOURCE_SPAN_ATTRIBUTE, source.span.spanId);
    }
    if (parent === undefined) {
      sink.setSdkAttribute(REPLAY_SOURCE_TRACE_ATTRIBUTE, this.cassette.trace.traceId);
      if (this.point !== undefined) {
        sink.setSdkAttribute(REPLAY_FROM_SPAN_ATTRIBUTE, this.point.span.spanId);
      }
    }

    return { session: this, source, action: decided.action, mode: decided.mode, error, step };
  }

  /**
   * The action for a call, by region:
   *
   * - the replay point, and its ancestors: run (an ancestor that diverged
   *   throws, as below);
   * - before it: llm, tool and retrieval are served from the recording,
   *   agent and function run again (SpanOptions.replay overrides);
   * - after it, or unmatched once it started: run live, except a tool,
   *   which passes the side-effect gate;
   * - a divergence before the replay point throws (onDivergence "error")
   *   or runs live through the gate (onDivergence "live").
   */
  private decide(
    call: ReplayCall,
    source: SourceNode | undefined,
    region: Region | undefined,
    diverged: boolean,
    verifiedEqual: boolean,
  ): { action: ReplayAction; mode: ReplayMode; blockedTool?: string } {
    const run = { action: "run", mode: "live" } as const;
    if (region === "point") {
      return run;
    }
    if (diverged && this.settings.onDivergence === "error" && !this.pointStarted) {
      return { action: "throw", mode: "blocked" };
    }
    if (region === "ancestor") {
      return run;
    }
    if (!diverged && region === "before") {
      const cache =
        call.replay === "cache" || (call.replay !== "rerun" && CACHED_KINDS.has(call.kind));
      if (!cache) {
        return run;
      }
      if (source !== undefined && call.canServe && this.servable(source)) {
        return { action: "serve", mode: "cached" };
      }
      // Cannot be served (a function cached by option without a usable
      // recording, or a caller that cannot serve): it runs, through the
      // gate if it is a tool.
    }
    if (call.kind !== "tool" || call.replay === "rerun") {
      return run;
    }
    // The side-effect gate: a tool runs live only when allowed to.
    const { liveTools } = this.settings;
    if (liveTools === "all" || liveTools.has(call.name)) {
      return run;
    }
    if (source !== undefined && verifiedEqual && call.canServe && this.servable(source)) {
      return { action: "serve", mode: "cached" };
    }
    return { action: "throw", mode: "blocked", blockedTool: call.name };
  }

  /** Records how a span of the replay ended. */
  onSpanEnd(replay: SpanReplay, status: SpanStatus, durationMs: number): void {
    replay.step.status = status;
    replay.step.durationMs = durationMs;
  }

  /**
   * The result, once the replayed function has settled: missing calls (a
   * recorded child of a span that ran, which the replay never made) and
   * whether the replay point was reached. Later spans change nothing.
   */
  finish<T>(outcome: ReplayResult<T>["outcome"], zeroTraceId: string): ReplayResult<T> {
    if (!this.finished) {
      for (const node of this.nodes) {
        // An unreached replay point is reported as such, below.
        if (node.consumed || node === this.point) {
          continue;
        }
        const expected = node.parent === undefined ? !this.rootClaimed : node.parent.consumed && node.parent.ran;
        if (expected) {
          this.divergences.push({
            kind: "missing_call",
            // Never made, so placed where it was recorded: a call recorded
            // after the replay point no longer being made is expected.
            region: this.region(node) === "after" ? "after" : "before",
            name: node.span.name,
            spanKind: node.span.kind,
            sourceSpanId: node.span.spanId,
            message: `The recorded ${node.span.kind} ${JSON.stringify(node.span.name)} (${node.span.spanId}) was not called in the replay`,
          });
        }
      }
      const point = this.point;
      if (point !== undefined && !this.pointStarted) {
        this.divergences.push({
          kind: "replay_point_not_reached",
          region: "point",
          name: point.span.name,
          spanKind: point.span.kind,
          sourceSpanId: point.span.spanId,
          message: `The replay never reached ${point.span.kind} ${JSON.stringify(point.span.name)} (${point.span.spanId})`,
        });
      }
      this.finished = true;
    }

    const calls = { cached: 0, live: 0, blocked: 0 };
    for (const step of this.steps) {
      calls[step.mode] += 1;
    }
    return {
      traceId: this.replayTraceId ?? zeroTraceId,
      sourceTraceId: this.cassette.trace.traceId,
      fromSpanId: this.point?.span.spanId ?? null,
      outcome,
      reachedReplayPoint: this.point === undefined ? null : this.pointStarted,
      inputsVerified: this.inputsVerified,
      divergences: [...this.divergences],
      calls,
      steps: this.steps.map((step) => ({ ...step })),
    };
  }
}
