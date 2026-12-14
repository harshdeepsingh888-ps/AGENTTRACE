import { describe, expect, test } from "vitest";

import { exampleOutline, outlineSpan } from "../test/spans";
import { replayPlan, replaySnippet } from "./replay";

describe("replayPlan", () => {
  test("from the failed get_weather: the first chat is served, with its usage", () => {
    const { spans } = exampleOutline();

    expect(replayPlan(spans, "a000000000000003")).toEqual({
      available: true,
      steps: 1,
      inputTokens: 180,
      outputTokens: 20,
      costUsd: 0.000039,
      costEstimated: false,
    });
  });

  test("from the last chat: everything before it is served; from the root, nothing", () => {
    const { spans } = exampleOutline();

    expect(replayPlan(spans, "a000000000000005")).toMatchObject({ available: true, steps: 3, inputTokens: 180 });
    expect(replayPlan(spans, "a000000000000001")).toMatchObject({ available: true, steps: 0, costUsd: 0 });
  });

  test("a served span's subtree counts as served; ancestors and functions run", () => {
    const spans = [
      outlineSpan({ spanId: "b000000000000001", name: "agent", kind: "agent", sequence: 1 }, [
        outlineSpan({ spanId: "b000000000000002", name: "plan", kind: "function", sequence: 2 }, [
          outlineSpan({ spanId: "b000000000000003", name: "chat", kind: "llm", sequence: 3, inputTokens: 10 }),
        ]),
        outlineSpan({ spanId: "b000000000000004", name: "search", kind: "tool", sequence: 4, costUsd: 0.5 }, [
          outlineSpan({ spanId: "b000000000000005", name: "embed", kind: "llm", sequence: 5, inputTokens: 7 }),
        ]),
        outlineSpan({ spanId: "b000000000000006", name: "act", kind: "function", sequence: 6 }, [
          outlineSpan({ spanId: "b000000000000007", name: "tool", kind: "tool", sequence: 7 }),
        ]),
        outlineSpan({ spanId: "b000000000000008", name: "after", kind: "tool", sequence: 8, inputTokens: 99 }),
      ]),
    ];

    // From "tool" inside "act": chat (in a function that reruns), and search
    // with the embed under it, are served. "act" is an ancestor and runs.
    // Only search recorded a cost, so the total is unknown.
    expect(replayPlan(spans, "b000000000000007")).toEqual({
      available: true,
      steps: 2,
      inputTokens: 17,
      outputTokens: 0,
      costUsd: null,
      costEstimated: false,
    });
  });

  test("the cost is the sum only when every served span recorded one", () => {
    const spans = [
      outlineSpan({ spanId: "d000000000000001", name: "agent", kind: "agent", sequence: 1 }, [
        outlineSpan({ spanId: "d000000000000002", name: "chat", kind: "llm", sequence: 2, costUsd: 0.25 }),
        outlineSpan({ spanId: "d000000000000003", name: "chat", kind: "llm", sequence: 3, costUsd: 0.5 }),
        outlineSpan({ spanId: "d000000000000004", name: "local", kind: "llm", sequence: 4 }),
        outlineSpan({ spanId: "d000000000000005", name: "chat", kind: "llm", sequence: 5 }),
      ]),
    ];

    expect(replayPlan(spans, "d000000000000004")).toMatchObject({ steps: 2, costUsd: 0.75 });
    // The unpriced "local" call is served too: its cost is unknown, not $0.
    expect(replayPlan(spans, "d000000000000005")).toMatchObject({ steps: 3, costUsd: null });
    // Nothing served: nothing spent.
    expect(replayPlan(spans, "d000000000000002")).toMatchObject({ steps: 0, costUsd: 0 });
  });

  test("a served cost the server estimated marks the total as an estimate", () => {
    const spans = [
      outlineSpan({ spanId: "e000000000000001", name: "agent", kind: "agent", sequence: 1 }, [
        outlineSpan({ spanId: "e000000000000002", name: "chat", kind: "llm", sequence: 2, costUsd: 0.25, costSource: "reported" }),
        outlineSpan({ spanId: "e000000000000003", name: "chat", kind: "llm", sequence: 3, costUsd: 0.000048, costSource: "estimated" }),
        outlineSpan({ spanId: "e000000000000004", name: "chat", kind: "llm", sequence: 4 }),
      ]),
    ];

    expect(replayPlan(spans, "e000000000000003")).toMatchObject({ costUsd: 0.25, costEstimated: false });
    expect(replayPlan(spans, "e000000000000004")).toMatchObject({ costUsd: 0.250048, costEstimated: true });
  });

  test("is unavailable for a span with no sequence, or one outside the first root", () => {
    const noSequence = [
      outlineSpan({ spanId: "c000000000000001", name: "agent", sequence: 1 }, [
        outlineSpan({ spanId: "c000000000000002", name: "legacy", sequence: null }),
      ]),
      outlineSpan({ spanId: "c000000000000003", name: "second root", sequence: 3 }),
    ];

    expect(replayPlan(noSequence, "c000000000000002")).toMatchObject({
      available: false,
      reason: expect.stringMatching(/no sequence number/),
    });
    expect(replayPlan(noSequence, "c000000000000003")).toMatchObject({
      available: false,
      reason: expect.stringMatching(/not under the trace's first root/),
    });
    expect(replayPlan([], "c000000000000001")).toMatchObject({ available: false });
  });
});

test("replaySnippet fills in the ids as string literals", () => {
  expect(replaySnippet("0af7651916cd43dd8448eb211c80319c", "a000000000000003")).toBe(
    [
      "const result = await at.replay(",
      "  {",
      '    sourceTraceId: "0af7651916cd43dd8448eb211c80319c",',
      '    fromSpanId: "a000000000000003",',
      "  },",
      "  () => /* call your agent's entry point */,",
      ");",
      "console.log(result.traceId, result.divergences);",
    ].join("\n"),
  );
});
