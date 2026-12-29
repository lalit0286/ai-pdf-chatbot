/**
 * Citations in an answer: "[1]", "[2][3]", "[1, 3]". Numbers refer to the
 * passages in the order they were given to the model, from 1.
 */

/** A bracket holding one or more numbers, separated by commas or semicolons. */
const CITATION = /\[(\s*\d{1,3}(?:\s*[,;]\s*\d{1,3})*\s*)\]/g;

export interface CitationReport {
  /** Valid passage numbers, in the order first cited, each once. */
  cited: number[];
  /** Numbers with no such passage: the model made them up. */
  invalid: number[];
}

export function findCitations(text: string, passageCount: number): CitationReport {
  const cited: number[] = [];
  const invalid: number[] = [];
  for (const match of text.matchAll(CITATION)) {
    for (const part of (match[1] ?? "").split(/[,;]/)) {
      const n = Number(part.trim());
      const list = n >= 1 && n <= passageCount ? cited : invalid;
      if (!list.includes(n)) list.push(n);
    }
  }
  return { cited, invalid };
}

/** A piece of answer text: plain text, or a citation of these passage numbers. */
export type AnswerPart = { type: "text"; text: string } | { type: "citation"; numbers: number[] };

/**
 * Splits an answer into text and citations, so a client can render each
 * citation as a link. Numbers out of range are left as plain text.
 */
export function splitCitations(text: string, passageCount: number): AnswerPart[] {
  const parts: AnswerPart[] = [];
  let last = 0;
  for (const match of text.matchAll(CITATION)) {
    const numbers = (match[1] ?? "").split(/[,;]/).map((part) => Number(part.trim()));
    if (!numbers.every((n) => n >= 1 && n <= passageCount)) continue;
    if (match.index > last) parts.push({ type: "text", text: text.slice(last, match.index) });
    parts.push({ type: "citation", numbers });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ type: "text", text: text.slice(last) });
  return parts;
}
