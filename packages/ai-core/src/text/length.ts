/**
 * How the chunker measures text. The chunk size and overlap are in whatever
 * unit this returns, so swapping in a real tokenizer (Phase 6) makes them
 * mean tokens with no other change.
 *
 * It must be monotonic: appending text never makes the length smaller. The
 * chunker binary-searches on that assumption.
 */
export type LengthFunction = (text: string) => number;

export interface LengthMeasure {
  /** Stored with the chunks, so we know what unit their size was measured in. */
  name: string;
  measure: LengthFunction;
}

/**
 * Unicode code points: "é" is 1, "😀" is 1 (though it is 2 UTF-16 units),
 * "नमस्ते" is 6. The default: honest, language-neutral, and cheap.
 */
export const characters: LengthMeasure = {
  name: "characters",
  measure: (text) => {
    let count = 0;
    // A string iterator walks code points, not UTF-16 units.
    for (const _ of text) count++;
    return count;
  },
};

/**
 * A rough token estimate: about 4 characters per token, which holds for
 * English with modern tokenizers and badly underestimates many other scripts
 * (Hindi can be close to 1 character per token). For illustration and the
 * learning tool only; Phase 6 replaces it with the embedding model's own
 * tokenizer.
 */
export const estimatedTokens: LengthMeasure = {
  name: "estimated-tokens",
  measure: (text) => Math.ceil(characters.measure(text) / 4),
};
