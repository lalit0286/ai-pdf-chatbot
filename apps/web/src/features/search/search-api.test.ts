import { describe, expect, it } from "vitest";
import { describeNotSearched, formatScore, passageHref } from "./search-api";

const ID = "0193f1a2-0000-7000-8000-000000000001";

describe("search helpers", () => {
  it("links a passage to its document, opened at its page", () => {
    expect(passageHref({ documentId: ID, pageNumber: 7 })).toBe(`/documents/${ID}?page=7`);
  });

  it("shows scores with three decimals, as the command-line tools do", () => {
    expect(formatScore(0.70312)).toBe("0.703");
    expect(formatScore(0.1994)).toBe("0.199");
  });

  it("says why each document was not searched", () => {
    expect(
      describeNotSearched([
        { id: ID, filename: "a.pdf", reason: "processing" },
        { id: ID, filename: "b.pdf", reason: "needs_reindex" },
        { id: ID, filename: "c.pdf", reason: "failed" },
      ]),
    ).toBe("a.pdf (still being processed), b.pdf (needs reindexing), c.pdf (processing failed)");
  });
});
