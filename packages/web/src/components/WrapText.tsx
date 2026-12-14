import type { ReactNode } from "react";

const SEPARATORS = new Set([".", "_", "/", ":", "-"]);
const UPPER = /\p{Lu}/u;
const LOWER = /\p{Ll}/u;
const DIGIT = /\p{N}/u;
const WORD = /[\p{L}\p{N}]/u;

/**
 * The parts of an identifier, where it may be split when it is wider than
 * its line: after a separator (`get_|weather`, `openai.|chat`), at a
 * camel-case hump (`WeatherTimeout|Error`, `Http2|Error`) and after an
 * acronym (`API|Connection`). Joined, the parts give the token back; a word
 * with none of these is one part.
 */
export function identifierParts(token: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let index = 1; index < token.length; index += 1) {
    const previous = token.charAt(index - 1);
    const current = token.charAt(index);
    const following = token.charAt(index + 1);
    const afterSeparator = SEPARATORS.has(previous) && WORD.test(current);
    const hump = (LOWER.test(previous) || DIGIT.test(previous)) && UPPER.test(current);
    const afterAcronym = UPPER.test(previous) && UPPER.test(current) && LOWER.test(following);
    if (afterSeparator || hump || afterAcronym) {
      parts.push(token.slice(start, index));
      start = index;
    }
  }
  parts.push(token.slice(start));
  return parts;
}

/**
 * Text that wraps between words, as usual. An identifier such as
 * `WeatherTimeoutError:` is an inline block: it moves to the next line
 * whole, and only when it is wider than the whole line does it split, at
 * the boundaries `identifierParts` finds, never between two letters of one
 * word. A part still too wide for the line breaks anywhere, as a last
 * resort.
 */
export function WrapText({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\s+)/).map((piece, index) => {
        const parts = identifierParts(piece);
        if (parts.length === 1) {
          return piece;
        }
        const nodes: ReactNode[] = [];
        parts.forEach((part, position) => {
          if (position > 0) nodes.push(<wbr key={position} />);
          nodes.push(part);
        });
        return (
          <span key={index} className="inline-block max-w-full break-words">
            {nodes}
          </span>
        );
      })}
    </>
  );
}
