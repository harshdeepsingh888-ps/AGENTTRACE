import { describe, expect, it } from "vitest";

import type { JsonValue } from "../api/types";
import { parseArguments, parseTranscript, type Transcript } from "./transcript";

function roles(transcript: Transcript | null): string[] {
  return transcript?.messages.map((message) => message.role) ?? [];
}

describe("OpenAI Chat Completions", () => {
  const input: JsonValue = {
    model: "gpt-4o-mini",
    messages: [
      { role: "system", content: "Answer weather questions." },
      { role: "user", content: "Do I need an umbrella in Oslo today?" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Oslo"}' } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: '{"temperatureC":14,"conditions":"light rain"}' },
    ],
    tools: [{ type: "function", function: { name: "get_weather" } }],
  };

  it("reads the request params as a transcript, tool calls and results included", () => {
    const transcript = parseTranscript(input, "input");
    expect(transcript?.format).toBe("openai-chat");
    expect(roles(transcript)).toEqual(["system", "user", "assistant", "tool"]);
    expect(transcript?.messages[2]?.parts).toEqual([
      { type: "tool_call", id: "call_1", name: "get_weather", arguments: { city: "Oslo" } },
    ]);
    expect(transcript?.messages[3]).toMatchObject({
      toolCallId: "call_1",
      parts: [{ type: "text", text: '{"temperatureC":14,"conditions":"light rain"}' }],
    });
  });

  it("reads the assistant message output, and an array of them for n > 1", () => {
    const output = { role: "assistant", content: "Yes, take an umbrella.", refusal: null };
    expect(parseTranscript(output, "output")).toEqual({
      format: "openai-chat",
      messages: [{ role: "assistant", toolCallId: null, parts: [{ type: "text", text: "Yes, take an umbrella." }] }],
    });
    expect(roles(parseTranscript([output, { ...output, content: "Probably." }], "output"))).toEqual([
      "assistant",
      "assistant",
    ]);
  });

  it("reads content parts, refusals and the legacy function_call", () => {
    const transcript = parseTranscript(
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "What is in this picture?" },
              { type: "image_url", image_url: { url: "https://example.com/x.png" } },
            ],
          },
          { role: "assistant", content: null, refusal: "I can't help with that." },
          { role: "assistant", content: null, function_call: { name: "lookup", arguments: "{bad json" } },
        ],
      },
      "input",
    );
    expect(transcript?.messages[0]?.parts).toEqual([
      { type: "text", text: "What is in this picture?" },
      { type: "image" },
    ]);
    expect(transcript?.messages[1]?.parts).toEqual([{ type: "refusal", text: "I can't help with that." }]);
    expect(transcript?.messages[2]?.parts).toEqual([
      { type: "tool_call", id: null, name: "lookup", arguments: "{bad json" },
    ]);
  });

  it("reads a bare messages array, as in examples/trace.json", () => {
    const transcript = parseTranscript([{ role: "user", content: "Do I need an umbrella?" }], "input");
    expect(transcript?.format).toBe("openai-chat");
    expect(roles(transcript)).toEqual(["user"]);
  });
});

describe("Anthropic Messages", () => {
  it("reads system, text, tool_use, tool_result and thinking blocks", () => {
    const transcript = parseTranscript(
      {
        model: "claude-sonnet-5-5",
        max_tokens: 1024,
        system: [{ type: "text", text: "Answer weather questions." }],
        messages: [
          { role: "user", content: "Umbrella in Oslo?" },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "I should check the weather.", signature: "sig" },
              { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Oslo" } },
            ],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_1",
                is_error: true,
                content: [{ type: "text", text: "timed out" }],
              },
            ],
          },
        ],
      },
      "input",
    );

    expect(transcript?.format).toBe("anthropic");
    expect(roles(transcript)).toEqual(["system", "user", "assistant", "user"]);
    expect(transcript?.messages[0]?.parts).toEqual([{ type: "text", text: "Answer weather questions." }]);
    expect(transcript?.messages[2]?.parts).toEqual([
      { type: "thinking", text: "I should check the weather." },
      { type: "tool_call", id: "toolu_1", name: "get_weather", arguments: { city: "Oslo" } },
    ]);
    expect(transcript?.messages[3]?.parts).toEqual([
      { type: "tool_result", toolCallId: "toolu_1", isError: true, parts: [{ type: "text", text: "timed out" }] },
    ]);
  });

  it("treats a string system prompt as the system message", () => {
    const transcript = parseTranscript({ system: "Be brief.", messages: [{ role: "user", content: "Hi" }] }, "input");
    expect(transcript?.format).toBe("anthropic");
    expect(transcript?.messages[0]).toEqual({
      role: "system",
      toolCallId: null,
      parts: [{ type: "text", text: "Be brief." }],
    });
  });

  it("reads the { role, content } output", () => {
    const transcript = parseTranscript(
      { role: "assistant", content: [{ type: "text", text: "Yes." }, { type: "redacted_thinking", data: "x" }] },
      "output",
    );
    expect(transcript?.format).toBe("anthropic");
    expect(transcript?.messages[0]?.parts).toEqual([
      { type: "text", text: "Yes." },
      { type: "thinking", text: "(redacted by the provider)" },
    ]);
  });
});

describe("OpenAI Responses", () => {
  it("reads instructions and a string input", () => {
    const transcript = parseTranscript(
      { model: "gpt-5", instructions: "Answer weather questions.", input: "Umbrella in Oslo?" },
      "input",
    );
    expect(transcript?.format).toBe("openai-responses");
    expect(roles(transcript)).toEqual(["instructions", "user"]);
  });

  it("reads input items: messages, function calls and their outputs", () => {
    const transcript = parseTranscript(
      {
        model: "gpt-5",
        input: [
          { role: "user", content: [{ type: "input_text", text: "Umbrella in Oslo?" }] },
          { type: "function_call", call_id: "call_9", name: "get_weather", arguments: '{"city":"Oslo"}' },
          { type: "function_call_output", call_id: "call_9", output: "light rain" },
        ],
      },
      "input",
    );
    expect(transcript?.format).toBe("openai-responses");
    expect(transcript?.messages).toEqual([
      { role: "user", toolCallId: null, parts: [{ type: "text", text: "Umbrella in Oslo?" }] },
      {
        role: "assistant",
        toolCallId: null,
        parts: [{ type: "tool_call", id: "call_9", name: "get_weather", arguments: { city: "Oslo" } }],
      },
      { role: "tool", toolCallId: "call_9", parts: [{ type: "text", text: "light rain" }] },
    ]);
  });

  it("reads output items: reasoning, message and function_call", () => {
    const transcript = parseTranscript(
      [
        { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Need the weather." }] },
        {
          type: "message",
          id: "msg_1",
          role: "assistant",
          content: [{ type: "output_text", text: "Take an umbrella.", annotations: [] }],
        },
        { type: "function_call", call_id: "call_2", name: "log", arguments: "{}" },
      ],
      "output",
    );
    expect(transcript?.format).toBe("openai-responses");
    expect(transcript?.messages.map((message) => message.parts[0]?.type)).toEqual([
      "thinking",
      "text",
      "tool_call",
    ]);
    expect(transcript?.messages[0]?.parts[0]).toEqual({ type: "thinking", text: "Need the weather." });
  });

  it("reads the plain text an abandoned stream recorded", () => {
    expect(parseTranscript("Take an umbr", "output")).toEqual({
      format: "text",
      messages: [{ role: "assistant", toolCallId: null, parts: [{ type: "text", text: "Take an umbr" }] }],
    });
  });

  it("keeps unknown built-in tool items as data", () => {
    const transcript = parseTranscript([{ type: "web_search_call", id: "ws_1", status: "completed" }], "output");
    expect(transcript?.messages[0]?.parts[0]).toMatchObject({ type: "other", label: "web_search_call" });
  });
});

describe("shapes that are not transcripts", () => {
  it.each<[string, JsonValue | undefined]>([
    ["undefined", undefined],
    ["null", null],
    ["a number", 42],
    ["an empty array", []],
    ["an array of strings", ["a", "b"]],
    ["an object of other data", { question: "Umbrella?" }],
    ["messages without roles", { messages: [{ content: "hi" }] }],
    ["a message with object content", { role: "user", content: { text: "hi" } }],
    ["items of unknown types", [{ type: "something_else" }]],
  ])("returns null for %s", (_label, value) => {
    expect(parseTranscript(value, "output")).toBeNull();
  });

  it("does not read a plain string input as a transcript", () => {
    expect(parseTranscript("hello", "input")).toBeNull();
  });
});

describe("parseArguments", () => {
  it("parses JSON strings and keeps malformed ones", () => {
    expect(parseArguments('{"a":1}')).toEqual({ a: 1 });
    expect(parseArguments("{oops")).toBe("{oops");
    expect(parseArguments({ a: 1 })).toEqual({ a: 1 });
    expect(parseArguments(undefined)).toBeNull();
  });
});
