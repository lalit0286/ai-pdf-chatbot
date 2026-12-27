import { describe, expect, it } from "vitest";
import { layoutPageText, type TextRun } from "./page-layout";

const run = (text: string, y: number, extra: Partial<TextRun> = {}): TextRun => ({
  text,
  x: 72,
  y,
  width: text.length * 6,
  height: 12,
  endOfLine: true,
  ...extra,
});

describe("layoutPageText", () => {
  it("joins lines with newlines and paragraphs with blank lines", () => {
    expect(
      layoutPageText([run("Line one", 740), run("line two", 726), run("New paragraph", 698)]),
    ).toBe("Line one\nline two\n\nNew paragraph");
  });

  it("joins pieces of one line, adding a space only at a visible gap", () => {
    expect(
      layoutPageText([
        run("Hello", 700, { endOfLine: false, width: 30 }),
        run("world", 700, { x: 110, endOfLine: false }), // gap of 8 units
        run("!", 700, { x: 140 }), // touching
      ]),
    ).toBe("Hello world!");
  });

  it("treats a jump upwards (a new column) as a paragraph break", () => {
    expect(layoutPageText([run("bottom of column one", 100), run("top of column two", 740)])).toBe(
      "bottom of column one\n\ntop of column two",
    );
  });

  it("skips empty runs but keeps their line ends", () => {
    expect(
      layoutPageText([
        run("a", 700, { endOfLine: false }),
        run("", 700, { endOfLine: true }),
        run("b", 700, { x: 200 }),
      ]),
    ).toBe("a\nb");
    expect(layoutPageText([])).toBe("");
  });
});
