import { EmbeddingError } from "./errors";
import { normalize } from "./vector";

/**
 * Checks a provider's vectors before anything uses them, and returns them
 * L2-normalized (length 1).
 *
 * A provider that returns the wrong number of vectors, or vectors of the
 * wrong length, would otherwise attach a vector to the wrong chunk or poison
 * search with values that compare as nonsense. Each check throws
 * `invalid_response`, a permanent error: it means a misconfiguration (wrong
 * EMBEDDING_DIMENSIONS) or a broken server, not bad luck.
 *
 * Normalizing makes dot product, cosine and Euclidean distance rank alike
 * (see vector.ts), and costs nothing for providers that already normalize.
 * Messages contain counts and positions, never values.
 */
export function validateEmbeddings(
  vectors: unknown,
  expected: { count: number; dimensions: number; provider?: string },
): number[][] {
  const fail = (message: string) =>
    new EmbeddingError("invalid_response", message, { provider: expected.provider });

  if (!Array.isArray(vectors)) throw fail("the response has no list of embeddings");
  if (vectors.length !== expected.count) {
    throw fail(`expected ${expected.count} embeddings, got ${vectors.length}`);
  }
  return vectors.map((vector: unknown, i) => {
    if (!Array.isArray(vector)) throw fail(`embedding ${i} is not a list of numbers`);
    if (vector.length !== expected.dimensions) {
      throw fail(
        `embedding ${i} has ${vector.length} dimensions, expected ${expected.dimensions}` +
          " (does EMBEDDING_DIMENSIONS match the model?)",
      );
    }
    let allZero = true;
    for (let d = 0; d < vector.length; d++) {
      const value: unknown = vector[d];
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw fail(`embedding ${i} contains a value that is not a finite number`);
      }
      if (value !== 0) allZero = false;
    }
    if (allZero) throw fail(`embedding ${i} is all zeros`);
    return normalize(vector as number[]);
  });
}
