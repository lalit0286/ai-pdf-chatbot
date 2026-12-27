/**
 * Does a PDF have a real text layer, or is it (mostly) pictures of pages?
 *
 * A scanned PDF often still yields a little text: a page number, a header
 * added by the scanner, a few characters of an embedded stamp. So "no text
 * at all" misses many scans. Instead count letters and digits (in any
 * script: \p{L} and \p{N}, so Hindi or Chinese count too) and compare with
 * the number of pages. A typical text page has well over 1,000; a scanned
 * page with a stray page number has under 10.
 *
 * What this can get wrong:
 * - A short PDF that genuinely has very little text (a one-page form, a
 *   poster with a title) looks scanned. That is acceptable: there would be
 *   almost nothing to search anyway.
 * - A mixed PDF (some text pages, many scanned pages) passes, and the scanned
 *   pages are silently missing from search. The per-page counts are returned
 *   so callers can log how many pages were empty.
 */

/** Below this many letters and digits per page on average, a PDF counts as scanned. */
export const MIN_TEXT_PER_PAGE = 20;

export interface TextLayerReport {
  /** Letters and digits per page, in page order. */
  meaningfulCharacters: number[];
  /** Pages with no letters or digits at all. */
  emptyPages: number;
  /** True if the PDF has too little text to be useful: probably scanned. */
  looksScanned: boolean;
}

// Combining marks (\p{M}) count too: in Devanagari the vowel signs and the
// virama are marks, so "नमस्ते" is 4 letters and 2 marks.
const MEANINGFUL = /[\p{L}\p{M}\p{N}]/gu;

export function inspectTextLayer(pageTexts: readonly string[]): TextLayerReport {
  const meaningfulCharacters = pageTexts.map((text) => text.match(MEANINGFUL)?.length ?? 0);
  const total = meaningfulCharacters.reduce((sum, count) => sum + count, 0);
  return {
    meaningfulCharacters,
    emptyPages: meaningfulCharacters.filter((count) => count === 0).length,
    looksScanned: total < MIN_TEXT_PER_PAGE * Math.max(1, pageTexts.length),
  };
}
