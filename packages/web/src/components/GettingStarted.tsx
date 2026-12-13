const SDK_SNIPPET = `import { createAgentTrace } from "@agenttrace/sdk";

// Reads AGENTTRACE_API_KEY and AGENTTRACE_BASE_URL.
const at = createAgentTrace();

const answer = await at.trace("my-agent", { input: { question } }, async () => {
  // Your agent's steps, LLM calls and tool calls.
});

// In a script: send what is still queued before the process exits.
await at.shutdown();`;

function CodeBlock({ children }: { children: string }) {
  return (
    <pre className="mt-2 overflow-x-auto rounded-md bg-gray-100 p-3 text-xs leading-relaxed text-gray-900 dark:bg-gray-900 dark:text-gray-100">
      <code>{children}</code>
    </pre>
  );
}

/** The empty trace list: how to get the first trace in, not a blank page. */
export function GettingStarted({ baseUrl }: { baseUrl: string }) {
  return (
    <section
      aria-labelledby="getting-started"
      className="mx-auto max-w-2xl rounded-lg border border-gray-200 p-6 dark:border-gray-800"
    >
      <h2 id="getting-started" className="text-lg font-semibold">
        Send your first trace
      </h2>
      <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
        No traces yet in this project. Traces appear here as soon as an agent sends them; turn on
        Live to watch them arrive.
      </p>

      <ol className="mt-4 list-decimal space-y-4 pl-5 text-sm">
        <li>
          Put the API key you connected with in the repository&apos;s <code>.env</code>:
          <CodeBlock>{`AGENTTRACE_API_KEY=<your key>\nAGENTTRACE_BASE_URL=${baseUrl}`}</CodeBlock>
        </li>
        <li>
          Run the example agent. It makes two LLM calls and a tool call that times out, then
          retries:
          <CodeBlock>npm run example</CodeBlock>
        </li>
        <li>
          Or trace your own agent with the SDK:
          <CodeBlock>{SDK_SNIPPET}</CodeBlock>
        </li>
      </ol>
    </section>
  );
}
