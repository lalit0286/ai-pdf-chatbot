/**
 * Cleaning extracted PDF text before chunking.
 *
 * Every step here changes the user's text, so each one is deliberately
 * conservative, and its comment says what it could damage. The output is what
 * chunk positions refer to ("position in the page's cleaned text").
 *
 * Paragraph breaks are kept as exactly one blank line ("\n\n"); every other
 * run of whitespace becomes a single space.
 */

/**
 * Typographic ligatures, as many PDFs encode "fi" or "ffl" as one character.
 * Expanded explicitly instead of using NFKC normalization, because NFKC also
 * rewrites things that carry meaning: "x²" becomes "x2", "½" becomes "1⁄2",
 * "ℌ" becomes "H".
 */
const LIGATURES: Record<string, string> = {
  "\uFB00": "ff",
  "\uFB01": "fi",
  "\uFB02": "fl",
  "\uFB03": "ffi",
  "\uFB04": "ffl",
  "\uFB05": "st",
  "\uFB06": "st",
};

/**
 * Control characters to drop: C0 and C1 controls except tab and newline,
 * plus DEL. NUL in particular cannot be stored in PostgreSQL text.
 * Damage: none expected; these have no visible meaning in prose.
 */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\u0000-\u0008\u000B\u000E-\u001F\u007F-\u009F]/g;

/**
 * Invisible characters that only get in the way: the byte-order mark and the
 * soft hyphen (an optional hyphenation point, never displayed mid-line).
 * Zero-width joiner and non-joiner are kept: they change how Hindi, Persian
 * and emoji sequences render, so removing them would damage text.
 */
const INVISIBLE = /[\uFEFF\u00AD]/g;

/** Spaces of every width (no-break, en, em, thin, ideographic, ...), and tab. */
const HORIZONTAL_SPACE = /[\t\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000 ]+/g;

/**
 * A word broken across lines with a hyphen: "infor-\nmation" -> "information".
 * Only between two lowercase letters, which keeps "COVID-\n19" and
 * "Smith-\nJones" intact. Damage: a compound that really has a hyphen and is
 * broken exactly there ("well-\nknown") loses it and becomes "wellknown".
 * There is no way to tell the two apart from the text alone.
 */
const HYPHENATED_LINE_END = /(\p{Ll})-\n(\p{Ll})/gu;

export function cleanText(raw: string): string {
  let text = raw
    // Canonical composition: "é" as e + combining accent becomes one "é".
    // NFC never changes how text looks or what it means; it makes the same
    // text compare equal, which matters for search later.
    .normalize("NFC")
    .replace(/[\uFB00-\uFB06]/g, (ligature) => LIGATURES[ligature] ?? ligature)
    // Windows and old Mac line endings, and form feed (a page or section
    // break) as a paragraph break.
    .replace(/\r\n?/g, "\n")
    .replace(/\f/g, "\n\n")
    .replace(CONTROL, "")
    .replace(INVISIBLE, "")
    .replace(HORIZONTAL_SPACE, " ")
    // Trailing and leading spaces on each line, so the patterns below see
    // line breaks cleanly.
    .replace(/ *\n */g, "\n");

  text = text.replace(HYPHENATED_LINE_END, "$1$2");

  // Blank line(s) = paragraph break: keep exactly one. A single line break
  // inside a paragraph is where the PDF wrapped a line, not part of the
  // meaning, so it becomes a space; otherwise sentence detection would treat
  // every line end as a sentence end. Damage: lists, tables, addresses and
  // poems lose their line structure.
  const paragraphs = text
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.replace(/\n/g, " ").replace(/ {2,}/g, " ").trim())
    .filter((paragraph) => paragraph.length > 0);

  return paragraphs.join("\n\n");
}
