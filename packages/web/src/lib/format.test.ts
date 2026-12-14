import { describe, expect, test } from "vitest";

import {
  formatDelta,
  formatBytes,
  formatCost,
  formatDuration,
  formatRelativeTime,
  formatTimestamp,
  formatTokenPair,
  formatTokens,
} from "./format";

describe("formatDuration", () => {
  test.each([
    [0, "0 ms"],
    [1, "1 ms"],
    [850, "850 ms"],
    [999, "999 ms"],
    [999.9, "999 ms"],
    [1000, "1 s"],
    [1250, "1.25 s"],
    [1999, "1.99 s"],
    [9999, "9.99 s"],
    [10_000, "10 s"],
    [12_345, "12.3 s"],
    [59_999, "59.9 s"],
    [60_000, "1 min"],
    [125_000, "2 min 5 s"],
    [3_599_999, "59 min 59 s"],
    [3_600_000, "1 h"],
    [3_720_000, "1 h 2 min"],
    [90_061_000, "25 h 1 min"],
  ])("%s ms → %s", (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected);
  });

  test.each([null, undefined, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    "%s is a dash",
    (value) => {
      expect(formatDuration(value)).toBe("—");
    },
  );
});

describe("formatTokens", () => {
  test.each([
    [0, "0"],
    [842, "842"],
    [1234, "1,234"],
    [9999, "9,999"],
    [10_000, "10k"],
    [12_345, "12.3k"],
    [999_999, "999.9k"],
    [1_000_000, "1M"],
    [1_234_567, "1.23M"],
    [2_000_000_000, "2000M"],
  ])("%s → %s", (count, expected) => {
    expect(formatTokens(count)).toBe(expected);
  });

  test("unrecorded or invalid counts are a dash", () => {
    expect(formatTokens(null)).toBe("—");
    expect(formatTokens(undefined)).toBe("—");
    expect(formatTokens(-3)).toBe("—");
  });

  test("a pair shows both sides, or a dash when neither was recorded", () => {
    expect(formatTokenPair(1234, 56)).toBe("1,234 / 56");
    expect(formatTokenPair(412, null)).toBe("412 / —");
    expect(formatTokenPair(null, null)).toBe("—");
  });
});

describe("formatCost", () => {
  test.each([
    [0, "$0"],
    [0.001806, "$0.0018"],
    [0.00063, "$0.00063"],
    [0.000001, "$0.000001"],
    [0.000043, "$0.000043"],
    [0.0000001, "$0.0000001"],
    [0.00000048, "$0.00000048"],
    [0.00000001, "$0.00000001"],
    [0.000000004, "<$0.00000001"],
    [0.0123, "$0.012"],
    [0.099999, "$0.10"],
    [0.5, "$0.50"],
    [0.999, "$1.00"],
    [1, "$1.00"],
    [1.999, "$2.00"],
    [12.345, "$12.35"],
    [1234.5, "$1,234.50"],
  ])("$%s → %s", (usd, expected) => {
    expect(formatCost(usd)).toBe(expected);
  });

  test("never uses exponent notation", () => {
    for (let exponent = -8; exponent <= 6; exponent += 1) {
      expect(formatCost(1.7 * 10 ** exponent)).not.toMatch(/e/i);
    }
  });

  test("unrecorded cost is a dash", () => {
    expect(formatCost(null)).toBe("—");
    expect(formatCost(-1)).toBe("—");
  });
});

describe("formatBytes", () => {
  test.each([
    [0, "0 B"],
    [512, "512 B"],
    [1000, "1 kB"],
    [12_345, "12.3 kB"],
    [4_500_000, "4.5 MB"],
  ])("%s → %s", (bytes, expected) => {
    expect(formatBytes(bytes)).toBe(expected);
  });
});

describe("formatRelativeTime", () => {
  const now = Date.parse("2026-01-15T12:00:00.000Z");
  const ago = (ms: number) => new Date(now - ms).toISOString();

  test.each([
    [0, "just now"],
    [9_000, "just now"],
    [42_000, "42 s ago"],
    [5 * 60_000, "5 min ago"],
    [3 * 3_600_000, "3 h ago"],
    [2 * 86_400_000, "2 d ago"],
    [45 * 86_400_000, "Dec 1, 2025"],
  ])("%s ms ago → %s", (ms, expected) => {
    expect(formatRelativeTime(ago(ms), now)).toBe(expected);
  });

  test("clock skew and bad input do not crash", () => {
    expect(formatRelativeTime(ago(-60_000), now)).toBe("in the future");
    expect(formatRelativeTime("not a date", now)).toBe("—");
  });
});

describe("formatTimestamp", () => {
  test("shows milliseconds and the zone (the tests run in UTC)", () => {
    expect(formatTimestamp("2026-01-15T09:30:00.120Z")).toBe("2026-01-15 09:30:00.120 UTC");
    expect(formatTimestamp("garbage")).toBe("—");
  });
});

describe("formatDelta", () => {
  test("signs a change with the unit's own formatting", () => {
    expect(formatDelta(1250, formatDuration)).toBe("+1.25 s");
    expect(formatDelta(-300, formatDuration)).toBe("\u2212300 ms");
    expect(formatDelta(12, formatTokens)).toBe("+12");
    expect(formatDelta(-0.0012, formatCost)).toBe("\u2212$0.0012");
  });

  test("says when nothing changed, and dashes what was not recorded", () => {
    expect(formatDelta(0, formatTokens)).toBe("no change");
    expect(formatDelta(null, formatTokens)).toBe("\u2014");
    expect(formatDelta(Number.NaN, formatTokens)).toBe("\u2014");
  });
});
