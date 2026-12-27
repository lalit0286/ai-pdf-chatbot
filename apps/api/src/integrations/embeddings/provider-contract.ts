import {
  cosineSimilarity,
  EmbeddingError,
  embeddingSpaceId,
  norm,
  type EmbeddingProvider,
} from "@pdf-chat/ai-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

export interface ContractSubject {
  provider: EmbeddingProvider;
  /** Requests the provider has made so far (to prove "nothing was sent"). */
  requestCount(): number;
  close(): Promise<void>;
}

async function embeddingError(promise: Promise<unknown>): Promise<EmbeddingError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof EmbeddingError) return error;
    throw error;
  }
  throw new Error("expected an EmbeddingError");
}

/**
 * What every EmbeddingProvider must do, whoever implements it. Run against
 * each adapter (with a fake server), the fake provider, and, in the live
 * test, a real provider. Assertions allow for real models, whose vectors for
 * the same text can differ in the last digits between batch and single calls.
 *
 * `options.large` runs the many-batches case; the live test skips it to
 * limit cost.
 */
export function describeProviderContract(
  name: string,
  setup: () => Promise<ContractSubject>,
  options: { large?: boolean } = { large: true },
): void {
  describe(`EmbeddingProvider contract: ${name}`, () => {
    let subject: ContractSubject;
    beforeAll(async () => {
      subject = await setup();
    });
    afterAll(async () => {
      await subject.close();
    });

    it("describes itself, and its space id is built from that description", () => {
      const { info, spaceId } = subject.provider;
      expect(info.provider).not.toBe("");
      expect(info.model).not.toBe("");
      expect(Number.isInteger(info.dimensions) && info.dimensions > 0).toBe(true);
      expect(info.maxInputTokens).toBeGreaterThan(0);
      expect(info.maxBatchSize).toBeGreaterThanOrEqual(1);
      expect(info.maxBatchTokens).toBeGreaterThan(0);
      expect(info.inputFormat).not.toBe("");
      expect(["estimate", "exact"]).toContain(info.tokenCounting);
      expect(spaceId).toBe(embeddingSpaceId(info));
    });

    it("returns one unit-length vector per text, in input order", async () => {
      const texts = [
        "The cat sat on the mat.",
        "Stock prices fell today.",
        "Water boils at 100 C.",
      ];
      const batch = await subject.provider.embedDocuments(texts);
      expect(batch.vectors).toHaveLength(texts.length);
      for (const [i, text] of texts.entries()) {
        const vector = batch.vectors[i] as number[];
        expect(vector).toHaveLength(subject.provider.info.dimensions);
        expect(norm(vector)).toBeCloseTo(1, 6);
        // Embedded alone, each text gives (practically) the same vector.
        const [alone] = (await subject.provider.embedDocuments([text])).vectors;
        expect(cosineSimilarity(vector, alone as number[])).toBeGreaterThan(0.999);
      }
      expect(
        cosineSimilarity(batch.vectors[0] as number[], batch.vectors[1] as number[]),
      ).toBeLessThan(0.99);
      expect(batch.stats.requests).toBeGreaterThanOrEqual(1);
      expect(batch.stats.estimatedTokens).toBeGreaterThan(0);
      if (batch.usage) expect(batch.usage.inputTokens).toBeGreaterThan(0);
    });

    it("embeds a query as one unit-length vector", async () => {
      const query = await subject.provider.embedQuery("Where did the cat sit?");
      expect(query.vector).toHaveLength(subject.provider.info.dimensions);
      expect(norm(query.vector)).toBeCloseTo(1, 6);
    });

    if (options.large) {
      it("splits more texts than one batch holds, keeping the order", async () => {
        const count = subject.provider.info.maxBatchSize * 2 + 3;
        const texts = Array.from(
          { length: count },
          (_, i) => `passage number ${i} about topic ${i * 7}`,
        );
        const before = subject.requestCount();
        const result = await subject.provider.embedDocuments(texts);
        expect(result.vectors).toHaveLength(count);
        expect(subject.requestCount() - before).toBeGreaterThanOrEqual(3);
        for (const i of [0, subject.provider.info.maxBatchSize, count - 1]) {
          const [alone] = (await subject.provider.embedDocuments([texts[i] as string])).vectors;
          expect(
            cosineSimilarity(result.vectors[i] as number[], alone as number[]),
          ).toBeGreaterThan(0.999);
        }
      });
    }

    it("returns nothing for no texts, without a request", async () => {
      const before = subject.requestCount();
      const result = await subject.provider.embedDocuments([]);
      expect(result.vectors).toEqual([]);
      expect(subject.requestCount()).toBe(before);
    });

    it("refuses an empty text before sending anything", async () => {
      const before = subject.requestCount();
      const error = await embeddingError(subject.provider.embedDocuments(["fine", "  "]));
      expect(error.kind).toBe("invalid_request");
      expect(error.inputIndex).toBe(1);
      expect(subject.requestCount()).toBe(before);
    });

    it("refuses an over-long text before sending anything, with a clear error", async () => {
      const before = subject.requestCount();
      const tooLong = "word ".repeat(subject.provider.info.maxInputTokens * 2);
      const error = await embeddingError(subject.provider.embedDocuments(["short", tooLong]));
      expect(error.kind).toBe("input_too_long");
      expect(error.temporary).toBe(false);
      expect(error.inputIndex).toBe(1);
      expect(error.message).toMatch(/Nothing was sent/);
      await expect(subject.provider.embedQuery(tooLong)).rejects.toMatchObject({
        kind: "input_too_long",
      });
      expect(subject.requestCount()).toBe(before);
    });

    it("stops at once when cancelled, without a request", async () => {
      const before = subject.requestCount();
      const controller = new AbortController();
      controller.abort();
      const error = await embeddingError(
        subject.provider.embedDocuments(["a text"], { signal: controller.signal }),
      );
      expect(error.kind).toBe("cancelled");
      expect(error.temporary).toBe(true);
      expect(subject.requestCount()).toBe(before);
    });
  });
}
