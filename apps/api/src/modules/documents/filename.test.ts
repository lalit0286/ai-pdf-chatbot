import { describe, expect, it } from "vitest";
import { cleanFilename, FILENAME_MAX_LENGTH, originalFilename } from "./filename";

describe("cleanFilename", () => {
  it.each([
    ["report.pdf", "report.pdf"],
    ["Quarterly Report  2026.PDF", "Quarterly Report 2026.pdf"],
    ["../../etc/passwd", "passwd.pdf"],
    ["..\\..\\windows\\system32\\evil.pdf", "evil.pdf"],
    ["C:\\Users\\ann\\notes.pdf", "notes.pdf"],
    ["report\u202Efdp.exe", "reportfdp.exe.pdf"],
    ["a\u0000b\u0007c.pdf", "abc.pdf"],
    ['what?<is>"this"*.pdf', "what__is__this__.pdf"],
    ["...", "document.pdf"],
    ["a %22quoted%22 name%0D%0A.pdf", "a _quoted_ name.pdf"],
    ["", "document.pdf"],
    ["  .hidden.pdf  ", "hidden.pdf"],
    ["Ünïcødé 日本語 файл.pdf", "Ünïcødé 日本語 файл.pdf"],
  ])("cleans %j to %j", (raw, expected) => {
    expect(cleanFilename(raw)).toBe(expected);
  });

  it("normalizes to NFC", () => {
    expect(cleanFilename("cafe\u0301.pdf")).toBe("caf\u00e9.pdf");
  });

  it("keeps long names to the limit, in characters, with the extension", () => {
    const name = cleanFilename(`${"文".repeat(500)}.pdf`);
    expect([...name]).toHaveLength(FILENAME_MAX_LENGTH);
    expect(name.endsWith("文.pdf")).toBe(true);
  });
});

describe("originalFilename", () => {
  it("keeps the raw name apart from NUL, up to 1024 characters", () => {
    expect(originalFilename("../a\u0000b.pdf")).toBe("../ab.pdf");
    expect([...originalFilename("x".repeat(5000))]).toHaveLength(1024);
  });
});
