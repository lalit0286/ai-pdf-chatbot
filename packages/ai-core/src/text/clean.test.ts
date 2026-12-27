import { describe, expect, it } from "vitest";
import { cleanText } from "./clean";

describe("cleanText", () => {
  it.each([
    ["empty", "", ""],
    ["only whitespace", " \n\t\n  \f ", ""],
    ["NUL and control characters", "a\u0000b\u0007c\u009Fd", "abcd"],
    ["Windows line endings", "one\r\ntwo\r\n\r\nthree", "one two\n\nthree"],
    ["runs of spaces and tabs", "a  \t b\u00A0\u2003c", "a b c"],
    ["a word hyphenated at a line end", "infor-\nmation", "information"],
    ["a real hyphen before a capital", "Smith-\nJones", "Smith- Jones"],
    ["a hyphen before a digit", "COVID-\n19", "COVID- 19"],
    ["a hyphen inside a line", "well-known", "well-known"],
    ["ligatures", "\uFB01nance and o\uFB04ine", "finance and offline"],
    ["soft hyphens and BOM", "\uFEFFhy\u00ADphen", "hyphen"],
    ["line wraps inside a paragraph", "first line\nsecond line", "first line second line"],
    [
      "paragraph breaks, kept as one blank line",
      "one\n\n\n\ntwo\n \n three",
      "one\n\ntwo\n\nthree",
    ],
    ["form feed as a paragraph break", "page one\fpage two", "page one\n\npage two"],
  ])("handles %s", (_label, raw, expected) => {
    expect(cleanText(raw)).toBe(expected);
  });

  it("composes accents (NFC) but leaves superscripts alone (no NFKC)", () => {
    expect(cleanText("cafe\u0301 x²")).toBe("caf\u00e9 x²");
  });

  it("keeps the zero-width joiner in emoji and Indic text", () => {
    expect(cleanText("👩‍💻 क्‍ष")).toBe("👩‍💻 क्‍ष");
  });

  it("keeps Hindi intact", () => {
    expect(cleanText("यह पहला वाक्य है।\nयह दूसरा है।")).toBe("यह पहला वाक्य है। यह दूसरा है।");
  });

  it("is idempotent", () => {
    const once = cleanText("A  messy\r\n\r\n\r\ntext-\nwith \u0000 junk\uFB01");
    expect(cleanText(once)).toBe(once);
  });
});
