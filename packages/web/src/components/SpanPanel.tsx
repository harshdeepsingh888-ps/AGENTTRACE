import { useId, useState, type ReactNode } from "react";

import { useSpanDetail } from "../api/queries";
import type { JsonValue, SpanDetail, SpanOutlineNode } from "../api/types";
import { formatBytes, formatDuration, formatTimestamp, formatTokens } from "../lib/format";
import type { ReplayPlan } from "../lib/replay";
import { FORMAT_LABELS, parseTranscript } from "../lib/transcript";
import { CopyButton } from "./CopyButton";
import { SpanCost } from "./Cost";
import { describeError } from "./ErrorState";
import { JsonTree } from "./JsonTree";
import { KindIcon } from "./KindIcon";
import { LongText } from "./LongText";
import { ReplayDialog } from "./ReplayDialog";
import { StatusBadge } from "./StatusBadge";
import { TranscriptView } from "./TranscriptView";

export const TRUNCATED_FIELDS_ATTRIBUTE = "agenttrace.truncated_fields";

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-gray-500 dark:text-gray-400">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

function Section({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="border-t border-gray-200 py-3 dark:border-gray-800">
      <div className="mb-2 flex items-center gap-2">
        <h3 id={id} className="text-sm font-semibold">
          {title}
        </h3>
        <div className="ml-auto flex items-center gap-2">{actions}</div>
      </div>
      {children}
    </section>
  );
}

function SpanErrorBox({ span }: { span: SpanOutlineNode }) {
  if (span.error === null) {
    return null;
  }
  const { type, message, stack } = span.error;
  return (
    <div
      role="alert"
      className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-100"
    >
      <p className="font-mono font-semibold">{type ?? "Error"}</p>
      <p className="mt-1 whitespace-pre-wrap break-words">
        <LongText text={message} />
      </p>
      {stack && (
        <details className="mt-2">
          <summary className="cursor-pointer select-none text-xs font-semibold">Stack trace</summary>
          <pre className="mt-1 overflow-x-auto whitespace-pre text-xs">
            <LongText text={stack} />
          </pre>
        </details>
      )}
    </div>
  );
}

/** `{ "agenttrace.truncated": true, limitBytes, preview }`, the SDK's stand-in for an oversized value. */
function truncatedMarker(value: JsonValue | undefined): { limitBytes: number | null; preview: string } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  if (value["agenttrace.truncated"] !== true) {
    return null;
  }
  return {
    limitBytes: typeof value.limitBytes === "number" ? value.limitBytes : null,
    preview: typeof value.preview === "string" ? value.preview : "",
  };
}

function Payload({ span, field }: { span: SpanDetail; field: "input" | "output" }) {
  const recorded = Object.prototype.hasOwnProperty.call(span, field);
  const value = span[field];
  const transcript = span.kind === "llm" && recorded ? parseTranscript(value, field) : null;
  const [view, setView] = useState<"transcript" | "json">("transcript");
  const marker = truncatedMarker(value);
  const title = field === "input" ? "Input" : "Output";

  if (!recorded) {
    return (
      <Section title={title}>
        <p className="text-sm italic text-gray-500">Not recorded.</p>
      </Section>
    );
  }

  const showTranscript = transcript !== null && view === "transcript";
  const toggle =
    span.kind === "llm" ? (
      <div role="group" aria-label={`${title} view`} className="flex rounded border border-gray-300 text-xs dark:border-gray-700">
        <button
          type="button"
          aria-pressed={showTranscript}
          disabled={transcript === null}
          title={transcript === null ? "Not a chat format this viewer recognises" : undefined}
          onClick={() => setView("transcript")}
          className="px-2 py-0.5 aria-pressed:bg-gray-900 aria-pressed:text-white disabled:opacity-50 dark:aria-pressed:bg-gray-100 dark:aria-pressed:text-gray-900"
        >
          Transcript
        </button>
        <button
          type="button"
          aria-pressed={!showTranscript}
          onClick={() => setView("json")}
          className="px-2 py-0.5 aria-pressed:bg-gray-900 aria-pressed:text-white dark:aria-pressed:bg-gray-100 dark:aria-pressed:text-gray-900"
        >
          Raw JSON
        </button>
      </div>
    ) : null;

  return (
    <Section
      title={title}
      actions={
        <>
          {showTranscript && <span className="text-xs text-gray-500">{FORMAT_LABELS[transcript.format]}</span>}
          {toggle}
          <CopyButton text={JSON.stringify(value, null, 2)} label={`Copy ${field} as JSON`} />
        </>
      }
    >
      {marker !== null ? (
        <div className="space-y-2 text-sm">
          <p className="rounded border border-amber-300 bg-amber-50 p-2 text-amber-900 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-100">
            Truncated by the SDK: the {field} was larger than
            {marker.limitBytes === null ? " its limit" : ` ${formatBytes(marker.limitBytes)}`}, so only a preview was
            kept.
          </p>
          <pre className="overflow-x-auto whitespace-pre-wrap break-words text-xs">
            <LongText text={marker.preview} />
          </pre>
        </div>
      ) : showTranscript ? (
        <TranscriptView transcript={transcript} />
      ) : (
        <JsonTree value={value ?? null} />
      )}
    </Section>
  );
}

function Attributes({ attributes }: { attributes: SpanDetail["attributes"] }) {
  const entries = Object.entries(attributes);
  return (
    <Section title="Attributes">
      {entries.length === 0 ? (
        <p className="text-sm italic text-gray-500">None.</p>
      ) : (
        <table className="w-full table-fixed text-left text-xs">
          <thead className="sr-only">
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Value</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
            {entries.map(([key, value]) => (
              <tr key={key}>
                <th scope="row" className="w-2/5 break-words py-1 pr-2 align-top font-mono font-normal text-gray-600 dark:text-gray-400">
                  {key}
                </th>
                <td className="py-1 align-top">
                  {value !== null && typeof value === "object" ? (
                    <JsonTree value={value} expandDepth={1} />
                  ) : (
                    <span className="whitespace-pre-wrap break-words font-mono">
                      <LongText text={typeof value === "string" ? value : String(value)} />
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Section>
  );
}

function TruncationNotice({ attributes }: { attributes: SpanDetail["attributes"] }) {
  const fields = attributes[TRUNCATED_FIELDS_ATTRIBUTE];
  if (!Array.isArray(fields) || fields.length === 0) {
    return null;
  }
  return (
    <p
      role="note"
      className="mt-3 rounded border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-100"
    >
      Fields truncated by the SDK: {fields.map((field) => String(field)).join(", ")}. They were over the SDK&apos;s
      maxPayloadBytes, so only a preview was recorded.
    </p>
  );
}

interface SpanPanelProps {
  traceId: string;
  span: SpanOutlineNode;
  /** What a replay from this span would do; omitted where replay is not offered. */
  replay?: ReplayPlan;
}

function ReplayFromHere({ traceId, span, plan }: { traceId: string; span: SpanOutlineNode; plan: ReplayPlan }) {
  const [open, setOpen] = useState(false);
  const reasonId = useId();
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={!plan.available}
        aria-describedby={plan.available ? undefined : reasonId}
        onClick={() => setOpen(true)}
        className="rounded-md border border-gray-300 px-2.5 py-1 text-sm font-medium hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-60 dark:border-gray-700 dark:hover:bg-gray-800"
      >
        Replay from here
      </button>
      {!plan.available && (
        <p id={reasonId} className="text-xs text-gray-600 dark:text-gray-400">
          {plan.reason}
        </p>
      )}
      {open && plan.available && (
        <ReplayDialog traceId={traceId} span={span} plan={plan} onClose={() => setOpen(false)} />
      )}
    </div>
  );
}

/**
 * The selected span. What the tree already has (timing, status, error)
 * shows at once; input, output and attributes are fetched for this span
 * only.
 */
export function SpanPanel({ traceId, span, replay }: SpanPanelProps) {
  const detail = useSpanDetail(traceId, span.spanId);

  return (
    <div className="px-4 pb-6">
      <div className="sticky top-0 z-10 -mx-4 bg-white px-4 pb-2 pt-3 dark:bg-gray-950">
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <KindIcon kind={span.kind} />
          <span className="min-w-0 break-words">{span.name}</span>
          <span className="ml-auto shrink-0">
            <StatusBadge status={span.status} />
          </span>
        </h2>
        {replay !== undefined && <ReplayFromHere traceId={traceId} span={span} plan={replay} />}
      </div>

      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
        <Fact label="Kind">{span.kind}</Fact>
        <Fact label="Started">
          <time dateTime={span.startTime}>{formatTimestamp(span.startTime)}</time>
        </Fact>
        <Fact label="Duration">{formatDuration(span.durationMs)}</Fact>
        {(span.model !== null || span.provider !== null) && (
          <Fact label="Model">
            {span.model ?? "—"}
            {span.provider !== null && <span className="text-gray-500"> ({span.provider})</span>}
          </Fact>
        )}
        {(span.inputTokens !== null || span.outputTokens !== null) && (
          <Fact label="Tokens">
            {formatTokens(span.inputTokens)} in / {formatTokens(span.outputTokens)} out
          </Fact>
        )}
        {(span.costUsd !== null || (span.costNote ?? null) !== null) && (
          <Fact label="Cost">
            <SpanCost span={span} attributes={detail.data?.attributes} />
          </Fact>
        )}
        <Fact label="Span ID">
          <span className="flex items-center gap-2">
            <code className="text-xs">{span.spanId}</code>
            <CopyButton text={span.spanId} label="Copy span ID" />
          </span>
        </Fact>
      </dl>

      <SpanErrorBox span={span} />

      {detail.isPending ? (
        <p role="status" className="mt-4 text-sm text-gray-500">
          Loading input and output ({formatBytes(span.payloadBytes)})…
        </p>
      ) : detail.isError ? (
        <div role="alert" className="mt-4 text-sm text-red-700 dark:text-red-400">
          <p>Could not load this span&apos;s input and output. {describeError(detail.error, "This span")}</p>
          <button type="button" onClick={() => void detail.refetch()} className="mt-1 underline">
            Retry
          </button>
        </div>
      ) : (
        <div className="mt-3">
          <TruncationNotice attributes={detail.data.attributes} />
          <Payload key={`${span.spanId}-input`} span={detail.data} field="input" />
          <Payload key={`${span.spanId}-output`} span={detail.data} field="output" />
          <Attributes attributes={detail.data.attributes} />
        </div>
      )}
    </div>
  );
}
