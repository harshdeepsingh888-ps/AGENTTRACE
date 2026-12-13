import { canonicalJson, canonicalSha256 } from "../../src/canonical";
import { serializePayload, toJsonValue } from "../../src/serialize";
import type { JsonValue } from "../../src/types";

/**
 * The cross-language contract: values, and what this SDK makes of them.
 * The Python SDK (python/tests/test_contract.py) must reproduce every
 * vector byte for byte. Run `npm run contract:fixture -w @agenttrace/sdk`
 * to rewrite fixtures/contract/canonical.json; a test fails while the
 * committed file differs from what this module builds.
 *
 * Inputs are written in a tagged form, because plain JSON cannot say what
 * Python type a value has (JavaScript writes 1.0 as 1):
 * - {"$float": "1e+21"}: a Python float (and a JavaScript number);
 * - {"$int": "9007199254740993"}: a Python int; JavaScript gets the
 *   nearest double, as JSON.parse would give it;
 * - {"$object": [[key, value], ...]}: an object, keys in insertion order
 *   (keys may be anything, even "$float");
 * - {"$bytes": "68656c6c6f"}: binary data, its bytes in hex (Python bytes,
 *   a JavaScript Buffer);
 * - other strings, booleans, null and arrays as themselves.
 */

type Tagged =
  | { $float: string }
  | { $int: string }
  | { $object: [string, Tagged][] }
  | { $bytes: string }
  | string
  | boolean
  | null
  | Tagged[];

const float = (value: number): Tagged => ({
  $float: Object.is(value, -0) ? "-0.0" : Number.isNaN(value) ? "nan" : String(value),
});
const int = (digits: string): Tagged => ({ $int: digits });
const object = (...entries: [string, Tagged][]): Tagged => ({ $object: entries });
const bytes = (hex: string): Tagged => ({ $bytes: hex });

/** Whether a tagged input holds binary data, which is not a JSON value. */
function hasBytes(tagged: Tagged): boolean {
  if (Array.isArray(tagged)) {
    return tagged.some(hasBytes);
  }
  if (tagged !== null && typeof tagged === "object") {
    return "$bytes" in tagged || ("$object" in tagged && tagged.$object.some(([, value]) => hasBytes(value)));
  }
  return false;
}

/** The JavaScript value a tagged input stands for. */
function decode(tagged: Tagged): unknown {
  if (Array.isArray(tagged)) {
    return tagged.map(decode);
  }
  if (tagged !== null && typeof tagged === "object") {
    if ("$float" in tagged) {
      const text = tagged.$float;
      return text === "nan" ? Number.NaN : text === "-0.0" ? -0 : Number(text);
    }
    if ("$int" in tagged) {
      return Number(tagged.$int);
    }
    if ("$bytes" in tagged) {
      return Buffer.from(tagged.$bytes, "hex");
    }
    const result: Record<string, unknown> = {};
    for (const [key, value] of tagged.$object) {
      result[key] = decode(value);
    }
    return result;
  }
  return tagged;
}

const VALUES: [string, Tagged][] = [
  ["integer float", float(1)],
  ["negative zero", float(-0)],
  ["0.1 + 0.2", float(0.1 + 0.2)],
  ["1e21", float(1e21)],
  ["1e20", float(1e20)],
  ["1e16", float(1e16)],
  ["1e-6", float(1e-6)],
  ["1e-7", float(1e-7)],
  ["1.234e-7", float(1.234e-7)],
  ["123e-20", float(123e-20)],
  ["-1.5", float(-1.5)],
  ["largest double", float(Number.MAX_VALUE)],
  ["smallest subnormal", float(Number.MIN_VALUE)],
  ["1.5e300", float(1.5e300)],
  ["123456789012345680000", float(123456789012345680000)],
  ["NaN", float(Number.NaN)],
  ["Infinity", float(Number.POSITIVE_INFINITY)],
  ["2^53 as int", int("9007199254740992")],
  ["2^53 + 1 as int", int("9007199254740993")],
  ["2^64 as int", int("18446744073709551616")],
  ["10^400 as int", int(`1${"0".repeat(400)}`)],
  ["small int", int("42")],
  ["negative int", int("-7")],
  ["empty string", ""],
  ["accents", "héllo wörld ñ"],
  ["emoji and modifiers", "😀👍🏽 family 👨‍👩‍👧"],
  ["CJK", "日本語のテキスト"],
  ["NUL", "a\u0000b"],
  ["lone high surrogate", "x\uD800y"],
  ["lone low surrogate", "x\uDC00y"],
  ["reversed pair", "\uDC00\uD800"],
  ["control characters", "\b\f\n\r\t\u0001\u001f\u007f"],
  ["line and paragraph separators", "  "],
  ["quotes and backslashes", 'say "hi" \\ </script>'],
  ["booleans and null", [true, false, null]],
  ["empty containers", [object(), [], [object()], [[]]]],
  [
    "nested out-of-order keys",
    object(
      ["zeta", object(["b", float(2)], ["a", float(1)])],
      ["alpha", [object(["y", "1"], ["x", "0"])]],
      ["Beta", null],
      ["_", true],
    ),
  ],
  ["keys sorted by UTF-16 code unit", object(["￿", "bmp"], ["😀", "astral"], ["a", "ascii"])],
  ["integer-like keys", object(["b", "1"], ["10", "2"], ["2", "3"], ["a", "4"], ["-1", "5"], ["01", "6"])],
  ["unstorable keys", object(["k\u0000", float(1)], ["k\uD800", float(2)])],
  ["keys that collide once sanitized", object(["a�", float(1)], ["z", float(2)], ["a\u0000", float(3)])],
  ["a tag name as a key", object(["$float", "not a number"])],
  [
    "mixed",
    object(
      ["messages", [object(["role", "user"], ["content", "Weather in Paris?"])]],
      ["temperature", float(0.7)],
      ["max_tokens", int("1024")],
      ["stop", null],
    ),
  ],
  ["empty binary", bytes("")],
  ["binary hello", bytes("68656c6c6f")],
  ["binary of zeros", bytes("000000")],
  ["binary, same length as hello", bytes("68656c6c70")],
  ["every byte value", bytes(Array.from({ length: 256 }, (_, index) => index.toString(16).padStart(2, "0")).join(""))],
  ["binary in an object", object(["image", bytes("89504e470d0a1a0a")], ["caption", "a cat"])],
  ["binaries in a list", [bytes("01"), bytes("0102"), "[Binary 1 bytes]"]],
];

/** Payloads near and over the truncation limit. */
const PAYLOAD_LIMIT = 1024;
const PAYLOADS: [string, Tagged][] = [
  ["ascii at the limit", "a".repeat(PAYLOAD_LIMIT - 2)],
  ["ascii one byte over", "a".repeat(PAYLOAD_LIMIT - 1)],
  ["emoji around the limit", "😀".repeat(300)],
  ["emoji over the limit", "x😀".repeat(400)],
  ["escapes over the limit", "\u0001\"\n".repeat(400)],
  ["lone surrogates over the limit", "\uD800ab".repeat(600)],
  [
    "object of many keys",
    object(...Array.from({ length: 120 }, (_, index): [string, Tagged] => [`key${119 - index}`, `value ${index} é`])),
  ],
  ["nested lists", Array.from({ length: 60 }, (_, index) => [float(index * 1.5), "😀", null])],
  ["over eight times the limit (no sha256)", "z".repeat(PAYLOAD_LIMIT * 9)],
  ["many small values over eight times", Array.from({ length: 3000 }, (_, index) => float(index))],
  ["binaries over the limit", Array.from({ length: 20 }, (_, index) => bytes(index.toString(16).padStart(2, "0").repeat(index + 1)))],
];

export interface ContractFixture {
  description: string;
  values: {
    name: string;
    input: Tagged;
    sanitized: string;
    canonicalRaw: string | null;
    canonical: string;
    sha256: string;
  }[];
  payloads: { name: string; input: Tagged; maxBytes: number; truncated: boolean; json: string }[];
}

export function buildContractFixture(): ContractFixture {
  return {
    description:
      "Generated by packages/sdk/test/helpers/contract-fixture.ts from the TypeScript SDK; do not edit. " +
      "sanitized is JSON.stringify(toJsonValue(input)); canonicalRaw is canonicalJson(input), null when the input " +
      "has binary data (not a JSON value); canonical and " +
      "sha256 are canonicalJson and canonicalSha256 of the sanitized value; json is JSON.stringify of " +
      "serializePayload(input, maxBytes).value.",
    values: VALUES.map(([name, input]) => {
      const value = decode(input);
      const sanitized = toJsonValue(value) as JsonValue;
      return {
        name,
        input,
        sanitized: JSON.stringify(sanitized),
        canonicalRaw: hasBytes(input) ? null : canonicalJson(value as JsonValue),
        canonical: canonicalJson(sanitized),
        sha256: canonicalSha256(sanitized),
      };
    }),
    payloads: PAYLOADS.map(([name, input]) => {
      const payload = serializePayload(decode(input), PAYLOAD_LIMIT);
      if (payload === undefined) {
        throw new Error(`payload ${name} has no JSON form`);
      }
      return { name, input, maxBytes: PAYLOAD_LIMIT, truncated: payload.truncated, json: JSON.stringify(payload.value) };
    }),
  };
}

/** The file's text, as committed. */
export function contractFixtureText(): string {
  return `${JSON.stringify(buildContractFixture(), null, 2)}\n`;
}
