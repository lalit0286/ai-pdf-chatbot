import { cosineSimilarity } from "@pdf-chat/ai-core";
import { describe, expect, it } from "vitest";
import { fakeVector } from "./fake";

const similarity = (a: string, b: string) =>
  cosineSimilarity(fakeVector(a, 256), fakeVector(b, 256));

describe("the fake provider has no understanding of meaning", () => {
  it("is deterministic", () => {
    expect(fakeVector("The cat sat.", 64)).toEqual(fakeVector("The cat sat.", 64));
  });

  it("scores texts that share words as similar", () => {
    expect(similarity("the cat sat on the mat", "the cat sat on a mat")).toBeGreaterThan(0.8);
  });

  it("scores synonyms as unrelated: it only sees words, not meanings", () => {
    expect(Math.abs(similarity("car", "automobile"))).toBeLessThan(0.2);
  });

  it("scores opposite meanings as similar when the words overlap", () => {
    expect(similarity("this movie was good", "this movie was not good")).toBeGreaterThan(0.8);
  });

  it("gives a non-zero vector even to punctuation", () => {
    expect(fakeVector("!!!", 16).some((x) => x !== 0)).toBe(true);
  });
});
