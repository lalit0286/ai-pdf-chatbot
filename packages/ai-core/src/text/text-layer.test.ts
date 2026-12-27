import { describe, expect, it } from "vitest";
import { inspectTextLayer, MIN_TEXT_PER_PAGE } from "./text-layer";

describe("inspectTextLayer", () => {
  it("treats no pages, or only blank pages, as scanned", () => {
    expect(inspectTextLayer([]).looksScanned).toBe(true);
    expect(inspectTextLayer(["", "  \n\n "])).toEqual({
      meaningfulCharacters: [0, 0],
      emptyPages: 2,
      looksScanned: true,
    });
  });

  it("is not fooled by a page number on every scanned page", () => {
    expect(inspectTextLayer(["1", "2", "- 3 -", "Page 4"]).looksScanned).toBe(true);
  });

  it("accepts ordinary text", () => {
    const report = inspectTextLayer(["The quick brown fox jumps over the lazy dog."]);
    expect(report.looksScanned).toBe(false);
    expect(report.emptyPages).toBe(0);
  });

  it("counts letters of any script, but not punctuation or symbols", () => {
    expect(inspectTextLayer(["नमस्ते दुनिया"]).meaningfulCharacters).toEqual([12]);
    expect(inspectTextLayer(["你好世界"]).meaningfulCharacters).toEqual([4]);
    expect(inspectTextLayer(["... --- !!! 🙂🙂🙂"]).meaningfulCharacters).toEqual([0]);
  });

  it("uses the average over all pages, at the exact threshold", () => {
    const enough = "a".repeat(MIN_TEXT_PER_PAGE * 3);
    expect(inspectTextLayer([enough, "", ""]).looksScanned).toBe(false);
    expect(inspectTextLayer([enough.slice(1), "", ""])).toMatchObject({
      looksScanned: true,
      emptyPages: 2,
    });
  });
});
