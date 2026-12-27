/**
 * Places in a text where a chunk may start or end, from the best kind of
 * place to the worst. Each list is sorted, starts at 0 and ends at the text's
 * length. Positions are UTF-16 indexes (what String.slice uses).
 *
 * Words, sentences and graphemes come from Intl.Segmenter, which implements
 * the Unicode text segmentation rules (UAX #29) for every script: Hindi
 * sentences end with "।", Chinese and Japanese have no spaces between words,
 * and both work without special cases. It is built into JavaScript, so this
 * stays free of dependencies.
 */
export interface Boundaries {
  /** Blank lines between paragraphs. */
  paragraphs: number[];
  sentences: number[];
  /** Every word boundary, including before and after spaces and punctuation. */
  words: number[];
  /**
   * Starts of real words (letters, digits, ideographs), not of spaces or
   * punctuation: where an overlap should begin, so the next chunk never
   * starts with ". " or ", ".
   */
  wordStarts: number[];
  /**
   * User-perceived characters. Cutting anywhere else could split a surrogate
   * pair ("😀" is two UTF-16 units), separate a Hindi consonant from its vowel
   * sign ("कि" is क + ि), or break an emoji sequence ("👩‍💻" is three code
   * points joined by a zero-width joiner). Every list above is a subset of
   * this one, so no cut ever splits a character.
   */
  graphemes: number[];
}

function segmentStarts(text: string, granularity: "grapheme" | "word" | "sentence"): number[] {
  const segmenter = new Intl.Segmenter("und", { granularity });
  const positions: number[] = [];
  for (const { index } of segmenter.segment(text)) positions.push(index);
  positions.push(text.length);
  return positions;
}

function wordLikeStarts(text: string): number[] {
  const segmenter = new Intl.Segmenter("und", { granularity: "word" });
  const positions: number[] = [];
  for (const { index, isWordLike } of segmenter.segment(text)) {
    if (isWordLike) positions.push(index);
  }
  return positions;
}

export function findBoundaries(text: string): Boundaries {
  const paragraphs = [0];
  for (const match of text.matchAll(/\n{2,}/g)) {
    // Both edges of the blank line: the end of one paragraph and the start of
    // the next. Trimming makes them equivalent for a chunk.
    paragraphs.push(match.index, match.index + match[0].length);
  }
  paragraphs.push(text.length);
  return {
    paragraphs: [...new Set(paragraphs)],
    sentences: segmentStarts(text, "sentence"),
    words: segmentStarts(text, "word"),
    wordStarts: wordLikeStarts(text),
    graphemes: segmentStarts(text, "grapheme"),
  };
}
