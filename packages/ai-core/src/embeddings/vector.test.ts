import { describe, expect, it } from "vitest";
import {
  cosineSimilarity,
  dotProduct,
  euclideanDistance,
  norm,
  normalize,
  VectorError,
  type Vector,
} from "./vector";

function errorKind(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof VectorError) return error.kind;
    throw error;
  }
  return undefined;
}

describe("vector maths, by hand", () => {
  it("computes the dot product", () => {
    expect(dotProduct([1, 2, 3], [4, 5, 6])).toBe(32);
    expect(dotProduct([1, 0, 0], [0, 1, 0])).toBe(0);
    expect(dotProduct([1, 2, 3], [-1, -2, -3])).toBe(-14);
  });

  it("computes the norm", () => {
    expect(norm([3, 4])).toBe(5);
    expect(norm([1, 2, 2])).toBe(3);
    expect(norm([0, 0, 0])).toBe(0);
  });

  it("computes the norm without overflowing or underflowing", () => {
    expect(norm([3e200, 4e200])).toBeCloseTo(5e200, -190);
    expect(norm([3e-200, 4e-200])).toBeGreaterThan(0);
  });

  it("normalizes to length 1, keeping the direction", () => {
    expect(normalize([3, 4])).toEqual([0.6, 0.8]);
    expect(norm(normalize([1, 2, 3]))).toBeCloseTo(1, 12);
  });

  it("gives cosine 1 for the same direction whatever the length", () => {
    expect(cosineSimilarity([1, 2, 3], [2, 4, 6])).toBeCloseTo(1, 12);
    expect(cosineSimilarity([1, 2, 3], [1, 2, 3])).toBe(1);
  });

  it("gives cosine 0 at right angles and -1 for opposite directions", () => {
    expect(cosineSimilarity([1, 0, 0], [0, 1, 0])).toBe(0);
    expect(cosineSimilarity([1, 2, 3], [-1, -2, -3])).toBeCloseTo(-1, 12);
  });

  it("matches the worked example in the README", () => {
    // cat, kitten, car from the explanation.
    const cat = [0.9, 0.8, 0.1];
    const kitten = [0.85, 0.75, 0.2];
    const car = [0.1, 0.2, 0.95];
    expect(dotProduct(cat, kitten)).toBeCloseTo(1.385, 10);
    expect(norm(cat)).toBeCloseTo(1.2083, 4);
    expect(cosineSimilarity(cat, kitten)).toBeCloseTo(0.9958, 4);
    expect(cosineSimilarity(cat, car)).toBeCloseTo(0.2926, 4);
    expect(euclideanDistance(cat, kitten)).toBeCloseTo(0.1225, 4);
    expect(euclideanDistance(cat, car)).toBeCloseTo(1.3124, 4);
  });

  it("ranks unit vectors identically by cosine, dot product and distance", () => {
    const query = normalize([0.9, 0.8, 0.1]);
    const candidates = [
      [0.85, 0.75, 0.2],
      [0.1, 0.2, 0.95],
      [0.5, 0.9, 0.3],
    ].map(normalize);
    const byCosine = rank(candidates, (v) => cosineSimilarity(query, v));
    const byDot = rank(candidates, (v) => dotProduct(query, v));
    const byDistance = rank(candidates, (v) => -euclideanDistance(query, v));
    expect(byDot).toEqual(byCosine);
    expect(byDistance).toEqual(byCosine);
    // distance² = 2 - 2·cos for unit vectors
    for (const v of candidates) {
      expect(euclideanDistance(query, v) ** 2).toBeCloseTo(2 - 2 * cosineSimilarity(query, v), 12);
    }
  });

  it("can rank differently by dot product when lengths differ", () => {
    const query = [1, 0, 0];
    const close = [0.9, 0.1, 0]; // nearly the same direction, short
    const long = [5, 5, 0]; // 45 degrees off, but long
    expect(cosineSimilarity(query, close)).toBeGreaterThan(cosineSimilarity(query, long));
    expect(dotProduct(query, long)).toBeGreaterThan(dotProduct(query, close));
  });

  describe("rejects invalid input", () => {
    const cases: [string, () => unknown, string][] = [
      ["mismatched dimensions (dot)", () => dotProduct([1, 2], [1, 2, 3]), "dimension_mismatch"],
      ["mismatched dimensions (cosine)", () => cosineSimilarity([1], [1, 2]), "dimension_mismatch"],
      [
        "mismatched dimensions (distance)",
        () => euclideanDistance([1], [1, 2]),
        "dimension_mismatch",
      ],
      ["an empty vector", () => dotProduct([], []), "empty"],
      ["an empty vector (norm)", () => norm([]), "empty"],
      ["a zero vector (normalize)", () => normalize([0, 0, 0]), "zero_vector"],
      ["a zero vector (cosine)", () => cosineSimilarity([0, 0], [1, 1]), "zero_vector"],
      ["NaN", () => dotProduct([1, Number.NaN], [1, 1]), "not_finite"],
      ["Infinity", () => cosineSimilarity([1, 1], [Infinity, 1]), "not_finite"],
      ["-Infinity (norm)", () => norm([-Infinity]), "not_finite"],
      [
        "an overflowing dot product",
        () => dotProduct([1e200, 1e200], [1e200, 1e200]),
        "not_finite",
      ],
    ];
    it.each(cases)("%s", (_label, run, kind) => {
      expect(errorKind(run)).toBe(kind);
    });
  });
});

function rank(vectors: Vector[], score: (v: Vector) => number): number[] {
  return vectors
    .map((v, i) => ({ i, s: score(v) }))
    .sort((a, b) => b.s - a.s)
    .map(({ i }) => i);
}
