import { describe, expect, it } from "vitest";
import { chunkPages } from "../chunking/chunk";
import { estimateTokens, tokenEstimate } from "./tokens";

describe("estimateTokens", () => {
  it.each([
    ["", 0],
    ["cat", 1],
    ["cats", 1],
    ["kitten", 2],
    ["The cat sat.", 4], // The, cat, sat, "."
    ["2026", 4],
    ["a  b", 3], // a, double space, b
    ["line\nbreak", 4], // line, newline, ⌈5/4⌉ = 2 for "break"
    ["café", 2], // "caf" + "é"
    ["नमस्ते", 6], // one per code point
    ["😀", 2],
  ])("estimates %j as %i", (text, expected) => {
    expect(estimateTokens(text)).toBe(expected);
  });

  it("overestimates ordinary English (about 4 characters per real token)", () => {
    const text =
      "Embedding models turn text into vectors. Texts with similar meanings get vectors " +
      "that point in similar directions, which is what lets a search find passages by meaning.";
    expect(estimateTokens(text)).toBeGreaterThan(text.length / 4);
  });

  it("never decreases as text is appended (the chunker relies on it)", () => {
    const samples = [
      "Hello  world.\n\nNew paragraph, 42 items: naïve café! नमस्ते दुनिया। 😀👍🏽 end",
      "aaaa aaaa\taaaa    1234567890 ......",
    ];
    for (const sample of samples) {
      let previous = 0;
      for (let end = 0; end <= sample.length; end++) {
        const count = estimateTokens(sample.slice(0, end));
        expect(count).toBeGreaterThanOrEqual(previous);
        previous = count;
      }
    }
  });

  it("works as the chunker's length measure", () => {
    const text = "The quick brown fox jumps over the lazy dog. ".repeat(40).trim();
    const chunks = chunkPages([{ pageNumber: 1, text }], {
      size: 50,
      overlap: 10,
      length: tokenEstimate,
    });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(estimateTokens(chunk.text)).toBeLessThanOrEqual(50);
  });
});
