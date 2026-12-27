import { describe, expect, it } from "vitest";
import { planBatches } from "./batching";
import { EmbeddingError, isTemporaryEmbeddingError } from "./errors";
import { embeddingSpaceId, type EmbeddingSpaceParts } from "./space";
import { validateEmbeddings } from "./validate";
import { norm } from "./vector";

describe("planBatches", () => {
  it("splits by item count", () => {
    expect(planBatches([1, 1, 1, 1, 1], { maxItems: 2, maxTokens: 100 })).toEqual([
      [0, 1],
      [2, 3],
      [4],
    ]);
  });

  it("splits by tokens, keeping the order", () => {
    expect(planBatches([40, 40, 40, 10, 90], { maxItems: 10, maxTokens: 100 })).toEqual([
      [0, 1],
      [2, 3],
      [4],
    ]);
  });

  it("fills a batch exactly to the token limit", () => {
    expect(planBatches([50, 50, 1], { maxItems: 10, maxTokens: 100 })).toEqual([[0, 1], [2]]);
  });

  it("returns no batches for no items", () => {
    expect(planBatches([], { maxItems: 5, maxTokens: 5 })).toEqual([]);
  });

  it("refuses an item that alone exceeds the token limit", () => {
    expect(() => planBatches([10, 200], { maxItems: 5, maxTokens: 100 })).toThrow(/item 1/);
  });

  it("refuses invalid limits and counts", () => {
    expect(() => planBatches([1], { maxItems: 0, maxTokens: 5 })).toThrow();
    expect(() => planBatches([1], { maxItems: 1, maxTokens: 0 })).toThrow();
    expect(() => planBatches([Number.NaN], { maxItems: 1, maxTokens: 5 })).toThrow();
  });
});

describe("embeddingSpaceId", () => {
  const base: EmbeddingSpaceParts = {
    provider: "gemini",
    endpoint: "generativelanguage.googleapis.com",
    model: "gemini-embedding-2",
    dimensions: 768,
    inputFormat: "gemini-task-prefix-v1",
  };

  it("is stable and readable", () => {
    expect(embeddingSpaceId(base)).toBe(
      "embedding-space/v1/provider=gemini/endpoint=generativelanguage.googleapis.com" +
        "/model=gemini-embedding-2/dimensions=768/input=gemini-task-prefix-v1/normalized=l2",
    );
    expect(embeddingSpaceId({ ...base })).toBe(embeddingSpaceId(base));
  });

  it.each<[string, Partial<EmbeddingSpaceParts>]>([
    ["provider", { provider: "openai-compatible" }],
    ["endpoint", { endpoint: "localhost:11434" }],
    ["model", { model: "gemini-embedding-001" }],
    ["dimensions", { dimensions: 1536 }],
    ["input formatting", { inputFormat: "none" }],
  ])("changes with the %s", (_label, change) => {
    expect(embeddingSpaceId({ ...base, ...change })).not.toBe(embeddingSpaceId(base));
  });

  it("cannot be confused by separators inside values", () => {
    const a = embeddingSpaceId({ ...base, model: "a/dimensions=1" });
    const b = embeddingSpaceId({ ...base, model: "a" });
    expect(a).not.toBe(b);
    expect(a).toContain("model=a%2Fdimensions%3D1");
  });

  it("refuses empty parts and bad dimensions", () => {
    expect(() => embeddingSpaceId({ ...base, model: " " })).toThrow(/model/);
    expect(() => embeddingSpaceId({ ...base, dimensions: 0 })).toThrow(/dimensions/);
  });
});

describe("validateEmbeddings", () => {
  const expected = { count: 2, dimensions: 3 };

  it("returns unit-length vectors in the same order", () => {
    const result = validateEmbeddings(
      [
        [3, 4, 0],
        [0, 0, 2],
      ],
      expected,
    );
    expect(result).toEqual([
      [0.6, 0.8, 0],
      [0, 0, 1],
    ]);
    for (const vector of result) expect(norm(vector)).toBeCloseTo(1, 12);
  });

  it.each<[string, unknown, RegExp]>([
    ["not a list", { embeddings: [] }, /no list/],
    ["too few", [[1, 2, 3]], /expected 2 embeddings, got 1/],
    [
      "too many",
      [
        [1, 2, 3],
        [1, 2, 3],
        [1, 2, 3],
      ],
      /got 3/,
    ],
    [
      "wrong dimensions",
      [
        [1, 2],
        [1, 2, 3],
      ],
      /embedding 0 has 2 dimensions, expected 3/,
    ],
    [
      "a non-number",
      [
        [1, "2", 3],
        [1, 2, 3],
      ],
      /not a finite number/,
    ],
    [
      "NaN",
      [
        [1, 2, 3],
        [1, Number.NaN, 3],
      ],
      /embedding 1 contains/,
    ],
    [
      "Infinity",
      [
        [1, 2, Infinity],
        [1, 2, 3],
      ],
      /not a finite number/,
    ],
    ["null", [null, [1, 2, 3]], /not a list of numbers/],
    [
      "all zeros",
      [
        [0, 0, 0],
        [1, 2, 3],
      ],
      /all zeros/,
    ],
  ])("rejects %s as invalid_response", (_label, vectors, message) => {
    let error: unknown;
    try {
      validateEmbeddings(vectors, expected);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(EmbeddingError);
    expect((error as EmbeddingError).kind).toBe("invalid_response");
    expect((error as EmbeddingError).message).toMatch(message);
    expect(isTemporaryEmbeddingError(error)).toBe(false);
  });
});

describe("EmbeddingError", () => {
  it.each([
    ["rate_limited", true],
    ["server_error", true],
    ["timeout", true],
    ["network", true],
    ["cancelled", true],
    ["quota_exhausted", false],
    ["authentication", false],
    ["invalid_request", false],
    ["input_too_long", false],
    ["invalid_response", false],
  ] as const)("classifies %s as temporary: %s", (kind, temporary) => {
    const error = new EmbeddingError(kind, "x");
    expect(error.temporary).toBe(temporary);
    expect(isTemporaryEmbeddingError(error)).toBe(temporary);
  });

  it("treats other errors as permanent", () => {
    expect(isTemporaryEmbeddingError(new Error("x"))).toBe(false);
  });

  it("adds details without losing the original ones", () => {
    const error = new EmbeddingError("rate_limited", "slow down", { status: 429, provider: "p" });
    const later = error.with({ attempts: 5 });
    expect(later).toMatchObject({ kind: "rate_limited", status: 429, provider: "p", attempts: 5 });
  });
});
