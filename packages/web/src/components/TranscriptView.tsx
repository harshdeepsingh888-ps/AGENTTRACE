import type { JsonValue } from "../api/types";
import type { Transcript, TranscriptMessage, TranscriptPart } from "../lib/transcript";
import { JsonTree } from "./JsonTree";
import { LongText } from "./LongText";

const ROLE_STYLES: Record<string, string> = {
  system: "border-gray-300 bg-gray-50 dark:border-gray-700 dark:bg-gray-900",
  developer: "border-gray-300 bg-gray-50 dark:border-gray-700 dark:bg-gray-900",
  instructions: "border-gray-300 bg-gray-50 dark:border-gray-700 dark:bg-gray-900",
  user: "border-sky-200 bg-sky-50 dark:border-sky-900 dark:bg-sky-950/40",
  assistant: "border-violet-200 bg-violet-50 dark:border-violet-900 dark:bg-violet-950/40",
  tool: "border-amber-200 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/40",
};

function formatArguments(value: JsonValue): string {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

function Part({ part }: { part: TranscriptPart }) {
  switch (part.type) {
    case "text":
      return (
        <p className="whitespace-pre-wrap break-words">
          <LongText text={part.text} />
        </p>
      );
    case "refusal":
      return (
        <p className="whitespace-pre-wrap break-words text-amber-800 dark:text-amber-300">
          <span className="font-semibold">Refusal: </span>
          <LongText text={part.text} />
        </p>
      );
    case "thinking":
      return (
        <details className="text-gray-600 dark:text-gray-400">
          <summary className="cursor-pointer select-none text-xs font-semibold uppercase tracking-wide">
            Thinking
          </summary>
          <p className="mt-1 whitespace-pre-wrap break-words">
            <LongText text={part.text} />
          </p>
        </details>
      );
    case "tool_call":
      return (
        <div className="rounded border border-amber-300 bg-white dark:border-amber-800 dark:bg-gray-950">
          <div className="border-b border-amber-200 px-2 py-1 text-xs dark:border-amber-900">
            <span className="font-semibold">Tool call</span> <code>{part.name}</code>
            {part.id && <span className="ml-2 text-gray-500">{part.id}</span>}
          </div>
          <pre className="overflow-x-auto whitespace-pre-wrap break-words p-2 text-xs">
            <LongText text={formatArguments(part.arguments)} />
          </pre>
        </div>
      );
    case "tool_result":
      return (
        <div className="rounded border border-amber-300 bg-white dark:border-amber-800 dark:bg-gray-950">
          <div className="border-b border-amber-200 px-2 py-1 text-xs dark:border-amber-900">
            <span className="font-semibold">Tool result</span>
            {part.toolCallId && <span className="ml-2 text-gray-500">for {part.toolCallId}</span>}
            {part.isError && <span className="ml-2 font-semibold text-red-700 dark:text-red-400">error</span>}
          </div>
          <div className="space-y-2 p-2">
            {part.parts.map((inner, index) => (
              <Part key={index} part={inner} />
            ))}
          </div>
        </div>
      );
    case "image":
      return <p className="text-xs italic text-gray-500">[image, not shown]</p>;
    case "other":
      return (
        <div>
          <p className="text-xs font-semibold text-gray-500">{part.label}</p>
          <JsonTree value={part.value} expandDepth={1} />
        </div>
      );
  }
}

function Message({ message }: { message: TranscriptMessage }) {
  return (
    <li className={`rounded-lg border p-3 text-sm ${ROLE_STYLES[message.role] ?? ROLE_STYLES.system}`}>
      <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-600 dark:text-gray-400">
        {message.role}
        {message.toolCallId && <span className="ml-2 normal-case text-gray-500">for {message.toolCallId}</span>}
      </p>
      {message.parts.length === 0 ? (
        <p className="text-xs italic text-gray-500">(no content)</p>
      ) : (
        <div className="space-y-2">
          {message.parts.map((part, index) => (
            <Part key={index} part={part} />
          ))}
        </div>
      )}
    </li>
  );
}

/** A transcript, every part rendered as text: never Markdown, never HTML. */
export function TranscriptView({ transcript }: { transcript: Transcript }) {
  return (
    <ol className="space-y-2">
      {transcript.messages.map((message, index) => (
        <Message key={index} message={message} />
      ))}
    </ol>
  );
}
