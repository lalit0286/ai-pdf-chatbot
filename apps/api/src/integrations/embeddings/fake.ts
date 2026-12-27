import { EmbeddingError, estimateTokens } from "@pdf-chat/ai-core";
import { FAKE_MODEL, INPUT_FORMATS } from "./catalog";
import type { EmbeddingTransport, TransportRequest, TransportResult } from "./transport";

/**
 * FOR AUTOMATED TESTS ONLY. IT HAS NO UNDERSTANDING OF MEANING.
 *
 * Each word is hashed to one of the vector's positions (the "hashing trick"),
 * so texts that share words get similar vectors and texts that do not are
 * unrelated. "car" and "automobile" score about 0; "good" and "not good"
 * score high. That is enough to test plumbing (order, batching, storage,
 * ranking code) deterministically and offline, and useless for real search.
 *
 * Configuration refuses it unless NODE_ENV=test, and createEmbeddingProvider
 * checks again, so it cannot be selected in development or production.
 */
export function createFakeTransport(options: { dimensions: number }): EmbeddingTransport {
  const { dimensions } = options;
  return {
    provider: "fake",
    endpoint: "local",
    model: FAKE_MODEL,
    dimensions,
    maxInputTokens: 8192,
    maxBatchSize: 100,
    maxBatchTokens: 100_000,
    inputFormat: INPUT_FORMATS.none,
    rejectsOverlongInput: true,

    async embed({ texts, signal }: TransportRequest): Promise<TransportResult> {
      await Promise.resolve();
      if (signal.aborted) {
        throw new EmbeddingError("cancelled", "the embedding request was cancelled", {
          provider: "fake",
        });
      }
      return {
        vectors: texts.map((text) => fakeVector(text, dimensions)),
        inputTokens: texts.reduce((sum, text) => sum + estimateTokens(text), 0),
      };
    },
  };
}

/** Deterministic: the same text always gives the same vector. Not normalized. */
export function fakeVector(text: string, dimensions: number): number[] {
  const vector = new Array<number>(dimensions).fill(0);
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const word of words) {
    const hash = fnv1a(word);
    const sign = hash & 1 ? 1 : -1;
    vector[(hash >>> 1) % dimensions] = (vector[(hash >>> 1) % dimensions] as number) + sign;
  }
  // A text with no words (only punctuation) still gets a non-zero vector.
  if (!vector.some((value) => value !== 0)) vector[fnv1a(text) % dimensions] = 1;
  return vector;
}

/** 32-bit FNV-1a over UTF-16 units: small, fast, well spread, deterministic. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}
