import { describe, expect, it } from "vitest";
import { characters, estimatedTokens, type LengthMeasure } from "../text/length";
import { chunkPages, type Chunk } from "./chunk";
import type { ChunkingOptions } from "./settings";

const opts = (
  size: number,
  overlap: number,
  length: LengthMeasure = characters,
): ChunkingOptions => ({
  size,
  overlap,
  length,
});
const chunk = (text: string, size: number, overlap = 0, length?: LengthMeasure) =>
  chunkPages([{ pageNumber: 1, text }], opts(size, overlap, length));
const texts = (chunks: Chunk[]) => chunks.map((c) => c.text);

const graphemeStarts = (text: string) => {
  const set = new Set<number>([text.length]);
  for (const { index } of new Intl.Segmenter("und", { granularity: "grapheme" }).segment(text)) {
    set.add(index);
  }
  return set;
};

/** Checks every property a chunking must have. */
function expectValidChunking(pageText: string, chunks: Chunk[], options: ChunkingOptions) {
  const measure = options.length.measure;
  const graphemes = graphemeStarts(pageText);
  chunks.forEach((c, i) => {
    // Exact span of the page text, trimmed, never splitting a character.
    expect(c.text).toBe(pageText.slice(c.start, c.end));
    expect(c.text).toBe(c.text.trim());
    expect(c.text.length).toBeGreaterThan(0);
    expect(graphemes.has(c.start) && graphemes.has(c.end)).toBe(true);
    expect(c.length).toBe(measure(c.text));
    // Within the size, unless it is a single unsplittable character.
    if (c.length > options.size) expect(graphemeStarts(c.text).size).toBe(2);
    const previous = chunks[i - 1];
    if (previous) {
      // Moves forward, and overlaps by at most the overlap setting.
      expect(c.start).toBeGreaterThan(previous.start);
      expect(c.end).toBeGreaterThan(previous.end);
      expect(c.overlap).toBe(Math.max(0, previous.end - c.start));
      if (c.overlap > 0)
        expect(measure(pageText.slice(c.start, previous.end))).toBeLessThanOrEqual(options.overlap);
    } else {
      expect(c.overlap).toBe(0);
    }
  });
  // No text lost: every non-whitespace character is in some chunk.
  const covered = new Array<boolean>(pageText.length).fill(false);
  for (const c of chunks) for (let i = c.start; i < c.end; i++) covered[i] = true;
  for (let i = 0; i < pageText.length; i++) {
    if (!/\s/.test(pageText[i] as string)) expect(covered[i], `character ${i} lost`).toBe(true);
  }
}

describe("chunkPages", () => {
  it("gives no chunks for empty or blank text", () => {
    expect(chunk("", 100)).toEqual([]);
    expect(chunk("   \n\n  ", 100)).toEqual([]);
  });

  it("keeps a short text whole", () => {
    expect(chunk("  Short text.  ", 100)).toEqual([
      { index: 0, pageNumber: 1, text: "Short text.", start: 2, end: 13, length: 11, overlap: 0 },
    ]);
  });

  it("splits on paragraphs first", () => {
    const a = "First paragraph, about apples.";
    const b = "Second paragraph, about pears.";
    expect(texts(chunk(`${a}\n\n${b}`, 40))).toEqual([a, b]);
  });

  it("then on sentences, then on words", () => {
    const sentences = "One two three. Four five six. Seven eight nine.";
    expect(texts(chunk(sentences, 30))).toEqual([
      "One two three. Four five six.",
      "Seven eight nine.",
    ]);
    expect(texts(chunk("alpha beta gamma delta epsilon", 12))).toEqual([
      "alpha beta",
      "gamma delta",
      "epsilon",
    ]);
  });

  it("cuts inside a word only when one word is longer than the size", () => {
    const word = "a".repeat(25);
    const chunks = chunk(word, 10);
    expect(texts(chunks)).toEqual(["a".repeat(10), "a".repeat(10), "a".repeat(5)]);
  });

  it("handles text with no punctuation", () => {
    const text = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
    const chunks = chunk(text, 50, 10);
    expectValidChunking(text, chunks, opts(50, 10));
    for (const c of chunks.slice(1)) expect(c.text).toMatch(/^word/); // starts on a word
  });

  it("respects exact boundaries: a text of exactly the size stays one chunk", () => {
    expect(texts(chunk("abcde fghij", 11))).toEqual(["abcde fghij"]);
    expect(texts(chunk("abcde fghij", 10))).toEqual(["abcde", "fghij"]);
  });

  it("never starts an overlap inside a word, even if that would give more overlap", () => {
    const chunks = chunk("Page three, first. Page three, second.", 20, 5);
    for (const c of chunks.slice(1)) expect(c.text).toMatch(/^(Page|three|first|second)/);
  });

  it("does not split a word to fill a chunk when it fits whole in the next", () => {
    expect(texts(chunk("hi there extraordinarily", 20))).toEqual(["hi there", "extraordinarily"]);
  });

  it("overlaps at word boundaries", () => {
    const chunks = chunk("one two three four five six seven eight", 20, 10);
    expect(texts(chunks)).toEqual([
      "one two three four",
      "three four five six",
      "five six seven eight",
    ]);
    expect(chunks[1]?.overlap).toBe("three four".length);
  });

  it("never splits emoji, including joined sequences and skin tones", () => {
    const text = "👩‍💻👍🏽🇮🇳".repeat(10);
    const chunks = chunk(text, 3);
    expectValidChunking(text, chunks, opts(3, 0));
    for (const c of chunks)
      expect([...new Intl.Segmenter().segment(c.text)].length).toBeGreaterThan(0);
  });

  it("chunks Hindi on sentence boundaries without separating vowel signs", () => {
    const text = "यह पहला वाक्य है। यह दूसरा वाक्य है। और यह तीसरा वाक्य है।";
    // The sentences are 17, 18 and 21 characters long.
    const chunks = chunk(text, 21);
    expect(texts(chunks)).toEqual(["यह पहला वाक्य है।", "यह दूसरा वाक्य है।", "और यह तीसरा वाक्य है।"]);
    const cut = chunk("किताबकिताबकिताब", 4);
    expectValidChunking("किताबकिताबकिताब", cut, opts(4, 0));
  });

  it("chunks Chinese, which has no spaces", () => {
    const text = "我们今天去公园散步。天气很好。我们很开心。".repeat(3);
    expectValidChunking(text, chunk(text, 15, 5), opts(15, 5));
  });

  it("never crosses pages, and numbers chunks across the document", () => {
    const pages = [
      { pageNumber: 1, text: "Page one text." },
      { pageNumber: 2, text: "" },
      { pageNumber: 3, text: "Page three, first. Page three, second." },
    ];
    const chunks = chunkPages(pages, opts(20, 5));
    expect(chunks.map((c) => c.index)).toEqual(chunks.map((_, i) => i));
    expect(chunks[0]).toMatchObject({ pageNumber: 1, text: "Page one text." });
    expect(chunks.some((c) => c.pageNumber === 2)).toBe(false);
    for (const page of pages) {
      const own = chunks.filter((c) => c.pageNumber === page.pageNumber);
      // Each chunk is a span of its own page, and a page's first chunk
      // repeats nothing from the page before.
      for (const c of own) expect(page.text.slice(c.start, c.end)).toBe(c.text);
      expect(own[0]?.overlap ?? 0).toBe(0);
    }
  });

  it("works with a different length measure", () => {
    const text = "word ".repeat(200).trim();
    const chunks = chunk(text, 25, 5, estimatedTokens);
    expectValidChunking(text, chunks, opts(25, 5, estimatedTokens));
    expect(chunks[0]?.text.length).toBeGreaterThan(80); // ~100 characters for 25 tokens
  });
});

// --- properties over random text ---------------------------------------------

/** Mulberry32: a tiny seeded PRNG, so a failure can be reproduced from its seed. */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = [
  "the",
  "report",
  "क्षेत्र",
  "किताब",
  "数据",
  "😀",
  "👩‍💻",
  "x²",
  "mid-term",
  "a".repeat(40),
  "e\u0301",
  "Dr.",
  "¿qué?",
];
const SEPARATORS = [" ", " ", " ", ". ", "! ", "। ", ", ", "\n\n"];

function randomText(next: () => number): string {
  const count = Math.floor(next() * 300);
  let text = "";
  for (let i = 0; i < count; i++) {
    text += WORDS[Math.floor(next() * WORDS.length)];
    text += SEPARATORS[Math.floor(next() * SEPARATORS.length)];
  }
  return text;
}

describe("chunking properties (random text)", () => {
  it("never loses text, respects the size and overlap, and is deterministic", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const next = random(seed);
      const text = randomText(next);
      const size = 20 + Math.floor(next() * 300);
      const overlap = Math.floor(next() * size * 0.6);
      const options = opts(size, overlap);
      const chunks = chunkPages([{ pageNumber: 1, text }], options);
      try {
        expectValidChunking(text, chunks, options);
        expect(chunkPages([{ pageNumber: 1, text }], options)).toEqual(chunks);
      } catch (error) {
        throw new Error(`seed ${seed} (size ${size}, overlap ${overlap}): ${String(error)}`);
      }
    }
  });
});
