import type { SpanOutlineNode } from "../api/types";
import { formatTokens } from "../lib/format";
import { replaySnippet, type ReplayPlan } from "../lib/replay";
import { CopyButton } from "./CopyButton";
import { Cost } from "./Cost";
import { Dialog } from "./Dialog";

interface ReplayDialogProps {
  traceId: string;
  span: SpanOutlineNode;
  plan: Extract<ReplayPlan, { available: true }>;
  onClose(): void;
}

/**
 * "3 steps (412 tokens, $0.000085)", or "3 steps (412 tokens)" when a
 * served step recorded no cost: an unknown cost is left out, never "$0".
 * "≈$0.000085", with the price date on hover, when the server estimated
 * some of it.
 */
export function ServedSummary({ plan }: { plan: Extract<ReplayPlan, { available: true }> }) {
  const steps = `${plan.steps.toLocaleString("en-US")} ${plan.steps === 1 ? "step" : "steps"}`;
  const tokens = `${formatTokens(plan.inputTokens + plan.outputTokens)} tokens`;
  if (plan.costUsd === null) {
    return <>{`${steps} (${tokens})`}</>;
  }
  return (
    <>
      {`${steps} (${tokens}, `}
      <Cost usd={plan.costUsd} source={plan.costEstimated ? "estimated" : "reported"} />)
    </>
  );
}

/**
 * How to replay this trace from the chosen span with the SDK: the code to
 * run, and what the replay will serve from the recording instead of
 * running.
 */
export function ReplayDialog({ traceId, span, plan, onClose }: ReplayDialogProps) {
  const snippet = replaySnippet(traceId, span.spanId);
  return (
    <Dialog
      title={`Replay from ${span.name}`}
      onClose={onClose}
      description={
        <p>
          Run this where your agent runs, with the AgentTrace SDK set up. Steps before this span are served from this
          recording, with no network calls and no cost; this span and everything after it run live. The replay is
          recorded as a new trace you can compare with this one.
        </p>
      }
    >
      <p className="text-sm font-medium" data-testid="replay-served">
        <ServedSummary plan={plan} /> will be served from the recording.
      </p>
      <div className="mt-3 rounded-md border border-gray-200 dark:border-gray-800">
        <div className="flex items-center border-b border-gray-200 px-3 py-1.5 text-xs text-gray-500 dark:border-gray-800 dark:text-gray-400">
          TypeScript
          <span className="ml-auto">
            <CopyButton text={snippet} label="Copy replay code" />
          </span>
        </div>
        <pre className="overflow-x-auto p-3 text-xs">
          <code>{snippet}</code>
        </pre>
      </div>
      <p className="mt-3 text-xs text-gray-600 dark:text-gray-400">
        Side-effecting functions should be wrapped as tools: a tool that would run live with new input is blocked
        unless you list it in <code>liveTools</code>. See docs/REPLAY.md.
      </p>
    </Dialog>
  );
}
