import { render } from "@testing-library/react";
import { describe, expect, test } from "vitest";

import { WrapText, identifierParts } from "./WrapText";

describe("identifierParts", () => {
  test("splits at camel-case humps, after an acronym and after separators", () => {
    expect(identifierParts("WeatherTimeoutError:")).toEqual(["Weather", "Timeout", "Error:"]);
    expect(identifierParts("APIConnectionError")).toEqual(["API", "Connection", "Error"]);
    expect(identifierParts("Http2Error")).toEqual(["Http2", "Error"]);
    expect(identifierParts("get_weather")).toEqual(["get_", "weather"]);
    expect(identifierParts("openai.chat")).toEqual(["openai.", "chat"]);
    expect(identifierParts("tools/get_weather")).toEqual(["tools/", "get_", "weather"]);
    expect(identifierParts("gpt-4o-mini")).toEqual(["gpt-", "4o-", "mini"]);
  });

  test("leaves words, numbers and ids that have no parts alone", () => {
    for (const token of ["error", "ok", "20", "—", "Oslo", "API", "5755149cf01c71b9", "x"]) {
      expect(identifierParts(token)).toEqual([token]);
    }
  });

  test("a separator at the end starts no empty part", () => {
    expect(identifierParts("weather.")).toEqual(["weather."]);
    expect(identifierParts("Error:")).toEqual(["Error:"]);
  });

  test("the parts always join back into the token", () => {
    for (const token of ["WeatherTimeoutError:", "__init__", "a.b.c", "URLError", "ABC", "aB", "..", "x_Y.z/W-v"]) {
      expect(identifierParts(token).join("")).toBe(token);
    }
  });
});

describe("WrapText", () => {
  test("keeps the text, and lets an identifier move to the next line whole before it splits between its parts", () => {
    const { container } = render(<WrapText text="WeatherTimeoutError: weather API timed out for Oslo" />);
    expect(container).toHaveTextContent("WeatherTimeoutError: weather API timed out for Oslo", { normalizeWhitespace: false });

    const identifiers = container.querySelectorAll("span");
    expect(identifiers).toHaveLength(1);
    const [identifier] = identifiers;
    expect(identifier).toHaveTextContent("WeatherTimeoutError:");
    // An inline block wraps as a whole, and splits only when it is wider than the line.
    expect(identifier).toHaveClass("inline-block", "max-w-full");
    expect(identifier?.querySelectorAll("wbr")).toHaveLength(2);
    expect(identifier?.innerHTML).toBe("Weather<wbr>Timeout<wbr>Error:");
  });

  test("plain words and short values render as plain text", () => {
    const { container } = render(<WrapText text="weather API timed out  for 20 ms" />);
    expect(container.innerHTML).toBe("weather API timed out  for 20 ms");
  });
});
