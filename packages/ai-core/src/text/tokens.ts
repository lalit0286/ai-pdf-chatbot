import type { LengthMeasure } from "./length";

/**
 * A local, deliberately high estimate of how many tokens an embedding model
 * will count. It is an ESTIMATE: Gemini publishes no offline tokenizer, and
 * every Ollama model has its own. Callers keep a safety margin on top.
 *
 * Rules, per piece of text:
 *
 * | piece                          | tokens        | real tokenizers, typically |
 * | ------------------------------ | ------------- | -------------------------- |
 * | run of ASCII letters (a word)  | ⌈length / 4⌉  | 1 for common words         |
 * | digit                          | 1 each        | 1 per 1 to 3 digits        |
 * | ASCII punctuation or symbol    | 1 each        | about 1                    |
 * | one space                      | 0             | merged into the next word  |
 * | other whitespace run           | 1             | about 1                    |
 * | any other character (é, न, 字) | 1 each        | 0.3 to 1.5                 |
 * | character outside the BMP (😀) | 2 each        | 1 to 3                     |
 *
 * English comes out roughly 15% above OpenAI's and Gemini's counts; Hindi
 * and most other scripts well above Gemini's (its large vocabulary covers
 * them) and around OpenAI's (where Hindi is expensive, sometimes above one
 * token per character). Unusual text (long random identifiers, base64) can
 * be underestimated: that is what the margin and the provider-side length
 * checks are for.
 *
 * Monotonic, as the chunker requires: appending text never lowers the count,
 * because every rule only ever adds (a word growing from 4 to 5 letters goes
 * from 1 to 2, never down).
 */
export function estimateTokens(text: string): number {
  let tokens = 0;
  for (const [piece] of text.matchAll(PIECES)) {
    const first = piece.codePointAt(0) as number;
    if (isAsciiLetter(first)) tokens += Math.ceil(piece.length / 4);
    else if (piece === " ") continue;
    else if (/^\s+$/u.test(piece)) tokens += 1;
    else if (first > 0xffff) tokens += 2;
    else tokens += 1; // a digit, ASCII punctuation, or any other single character
  }
  return tokens;
}

/** Words, whitespace runs, and every other code point on its own. */
const PIECES = /[A-Za-z]+|\s+|[\s\S]/gu;

const isAsciiLetter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);

/**
 * The estimate as a chunker length measure, so chunk sizes can be set in
 * (estimated) tokens. The name is stored with the chunks.
 */
export const tokenEstimate: LengthMeasure = {
  name: "token-estimate-v1",
  measure: estimateTokens,
};
