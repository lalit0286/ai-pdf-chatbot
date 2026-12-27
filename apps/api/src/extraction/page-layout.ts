/**
 * Turns the positioned text pieces a PDF library returns into plain text with
 * line and paragraph breaks. A PDF has no notion of either: it only places
 * strings at coordinates, so both are guessed from geometry.
 */

export interface TextRun {
  text: string;
  /** Left edge and baseline, in PDF units (y grows upwards). */
  x: number;
  y: number;
  width: number;
  /** Roughly the font size. */
  height: number;
  /** The library says a line ends after this run. */
  endOfLine: boolean;
}

/**
 * A vertical gap between two lines larger than this many line heights is a
 * paragraph break. Normal line spacing is 1.1 to 1.3; a blank line is about 2.
 */
const PARAGRAPH_GAP = 1.6;

/**
 * Runs are taken in the order the PDF stores them, which is usually, but not
 * always, reading order: multi-column layouts, tables, headers and footers can
 * come out interleaved. Fixing that needs layout analysis, which is out of
 * scope; this only decides where lines and paragraphs break.
 */
export function layoutPageText(runs: readonly TextRun[]): string {
  let out = "";
  let previous: TextRun | null = null;
  let lineEnded = false;

  for (const run of runs) {
    if (run.text.length === 0) {
      if (run.endOfLine) lineEnded = true;
      continue;
    }
    if (previous) {
      const height = Math.max(previous.height, run.height, 1);
      const sameLine = !lineEnded && Math.abs(run.y - previous.y) < height * 0.5;
      if (sameLine) {
        // Pieces of one line: add a space where there is a visible gap and
        // neither side already has one.
        const gap = run.x - (previous.x + previous.width);
        if (gap > height * 0.15 && !/\s$/.test(out) && !/^\s/.test(run.text)) out += " ";
      } else {
        const drop = previous.y - run.y;
        // A big step down is a new paragraph; a step up means the text jumped
        // (next column, a sidebar, a footnote): treat that as a break too.
        out += drop > height * PARAGRAPH_GAP || drop < -height * 0.5 ? "\n\n" : "\n";
      }
    }
    out += run.text;
    previous = run;
    lineEnded = run.endOfLine;
  }
  return out;
}
