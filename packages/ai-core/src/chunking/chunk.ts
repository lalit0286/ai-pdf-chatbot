import { findBoundaries } from "./boundaries";
import type { ChunkingOptions } from "./settings";

/**
 * A piece of one page's cleaned text.
 *
 * `start` and `end` are UTF-16 indexes into that page's cleaned text, so
 * `pageText.slice(start, end) === text`: a citation can point at the exact
 * span. The chunk never has whitespace at either end.
 */
export interface Chunk {
  /** 0-based, across the whole document. */
  index: number;
  /** 1-based. */
  pageNumber: number;
  text: string;
  start: number;
  end: number;
  /** In the length measure's unit. */
  length: number;
  /**
   * How many UTF-16 units at the start of `text` repeat the end of the
   * previous chunk (0 for the first chunk of a page): `text.slice(0, n)`.
   */
  overlap: number;
}

export interface PageText {
  pageNumber: number;
  /** Cleaned text (see cleanText). */
  text: string;
}

/**
 * Prefer a coarse boundary (paragraph, then sentence, then word) only while it
 * still fills at least this share of the limit. Otherwise a short heading
 * followed by a long paragraph would become a chunk of its own, a few words
 * long; taking a finer boundary instead keeps the heading together with the
 * start of the text it introduces.
 */
const MIN_FILL = 0.5;

const isSpace = (char: string | undefined) => char !== undefined && /\s/.test(char);

/**
 * Chunks one page. The idea:
 *
 * 1. From the current start, find the farthest end that keeps the chunk
 *    within `size`, trying boundaries from best to worst: the end of a
 *    paragraph, then of a sentence, then of a word, and only then between two
 *    characters (graphemes) inside a word.
 * 2. Trim the whitespace at both ends and emit the chunk.
 * 3. Start the next chunk a little before this one ended, so it repeats up to
 *    `overlap` of it, again preferring to start at a sentence or word
 *    boundary rather than in the middle of a word.
 *
 * Lengths are measured with the given function on the actual slice, never by
 * adding up pieces, so a tokenizer (where lengths do not simply add) works.
 */
function chunkPage(text: string, options: ChunkingOptions): Omit<Chunk, "index" | "pageNumber">[] {
  const { size, overlap } = options;
  const measure = (from: number, to: number) => options.length.measure(text.slice(from, to));
  const boundaries = findBoundaries(text);
  const wordEnds = new Set(boundaries.words);

  /**
   * The largest boundary in `list` that is greater than `after` and keeps
   * text.slice(start, boundary) within `size`. Binary search: the length only
   * grows as the end moves right.
   */
  function farthestEnd(list: number[], start: number, after: number): number | null {
    let low = firstIndexAbove(list, after);
    let high = list.length - 1;
    let best: number | null = null;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const position = list[mid] as number;
      if (measure(start, position) <= size) {
        best = position;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return best;
  }

  /**
   * The smallest boundary in `list` within (after, end) that keeps
   * text.slice(boundary, end) within `overlap`: the longest overlap allowed.
   */
  function earliestStart(list: number[], after: number, end: number): number | null {
    let low = firstIndexAbove(list, after);
    let high = firstIndexAbove(list, end - 1) - 1; // boundaries < end
    let best: number | null = null;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const position = list[mid] as number;
      if (measure(position, end) <= overlap) {
        best = position;
        high = mid - 1;
      } else {
        low = mid + 1;
      }
    }
    return best;
  }

  /**
   * Where a chunk starting at `start` should end, beyond `after`.
   *
   * Paragraph and sentence ends are taken only if the chunk is at least half
   * full; otherwise any word end will do. Cutting inside a word happens only
   * when no word end fits at all, that is, when the next word alone is
   * longer than the size. Filling a chunk is never a reason to split a word
   * that would fit whole in the next one.
   */
  function chooseEnd(start: number, after: number): number | null {
    if (measure(start, text.length) <= size) return text.length;
    for (const level of ["paragraphs", "sentences"] as const) {
      const end = farthestEnd(boundaries[level], start, after);
      if (end !== null && measure(start, end) >= size * MIN_FILL) return end;
    }
    return (
      farthestEnd(boundaries.words, start, after) ?? farthestEnd(boundaries.graphemes, start, after)
    );
  }

  /**
   * Where the chunk after [start, end) should start, to overlap it by up to
   * `overlap`: at a sentence start if that gives at least half the overlap,
   * else at the start of any word. If not even the last word fits in the
   * overlap, there is no overlap: a fragment like "irst." repeats nothing
   * useful. The one exception is a chunk that itself ended inside a word (a
   * word longer than the size): then the overlap continues that word.
   */
  function chooseNextStart(start: number, end: number): number {
    if (overlap === 0) return end;
    const sentence = earliestStart(boundaries.sentences, start, end);
    if (sentence !== null && measure(sentence, end) >= overlap * MIN_FILL) return sentence;
    const word = earliestStart(boundaries.wordStarts, start, end);
    if (word !== null) return word;
    const endsInsideWord = !wordEnds.has(end);
    return (endsInsideWord && earliestStart(boundaries.graphemes, start, end)) || end;
  }

  const skipSpace = (position: number) => {
    let p = position;
    while (p < text.length && isSpace(text[p])) p++;
    return p;
  };

  const chunks: Omit<Chunk, "index" | "pageNumber">[] = [];
  let start = skipSpace(0);
  let previousEnd = 0; // end of the previous chunk, for overlap and progress

  while (start < text.length) {
    // The chunk must end beyond the previous one, or the loop would not
    // move: past the first non-space character after it, so that trimming
    // trailing spaces cannot bring the end back to where the last one ended.
    const mustPass = skipSpace(previousEnd);
    let end = chooseEnd(start, mustPass);
    if (end === null && start < previousEnd) {
      // Even with the smallest step, repeating the overlap leaves no room for
      // anything new (a long word right after it). Drop the overlap.
      start = mustPass;
      if (start >= text.length) break;
      end = chooseEnd(start, mustPass);
    }
    if (end === null) {
      // A single character (grapheme) longer than the size, which only a
      // tiny size or an unusual length function allows: emit it whole rather
      // than split it.
      end = boundaries.graphemes[firstIndexAbove(boundaries.graphemes, start)] ?? text.length;
    }

    let trimmedEnd = end;
    while (trimmedEnd > start && isSpace(text[trimmedEnd - 1])) trimmedEnd--;
    chunks.push({
      text: text.slice(start, trimmedEnd),
      start,
      end: trimmedEnd,
      length: measure(start, trimmedEnd),
      overlap: Math.max(0, previousEnd - start),
    });
    previousEnd = trimmedEnd;

    if (skipSpace(trimmedEnd) >= text.length) break;
    const next = skipSpace(chooseNextStart(start, trimmedEnd));
    start = next > start ? next : skipSpace(trimmedEnd);
  }
  return chunks;
}

/** Index of the first element greater than `value` in a sorted list. */
function firstIndexAbove(list: number[], value: number): number {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if ((list[mid] as number) <= value) low = mid + 1;
    else high = mid;
  }
  return low;
}

/**
 * Chunks a document, page by page. A chunk never spans two pages, so every
 * chunk's page number is exact and a citation can say "page 4" with
 * certainty. The cost: a sentence or paragraph that runs over a page break is
 * cut in two, and the two halves are retrieved separately; the end of each
 * page also tends to give a short chunk. Overlap does not cross pages either.
 */
export function chunkPages(pages: readonly PageText[], options: ChunkingOptions): Chunk[] {
  const chunks: Chunk[] = [];
  for (const page of pages) {
    for (const chunk of chunkPage(page.text, options)) {
      chunks.push({ ...chunk, index: chunks.length, pageNumber: page.pageNumber });
    }
  }
  return chunks;
}
