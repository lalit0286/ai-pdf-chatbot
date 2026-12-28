import { VectorStoreError, type VectorRecord, type VectorStore } from "@pdf-chat/ai-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * What every VectorStore must do. To test a new adapter, call
 *
 *   describeVectorStoreContract("my-store", async () => ({
 *     store: await openMyStore(...),          // an EMPTY store
 *     reopen: () => openMyStore(...),         // optional: same data, new connection
 *     cleanup: async () => { ... },           // drop the test data
 *   }));
 *
 * from a *.test.ts file. Vectors are 3-dimensional so the expected scores can
 * be worked out by hand: [1, 0, 0] against [0.6, 0.8, 0] is 0.6.
 */
export interface VectorStoreSubject {
  store: VectorStore;
  /** A second connection to the same data, if the store persists. */
  reopen?: () => Promise<VectorStore>;
  cleanup: () => Promise<void>;
}

const SPACE = "embedding-space/v1/test=a";
const OTHER_SPACE = "embedding-space/v1/test=b";
const ANN = "user-ann";
const BOB = "user-bob";

const record = (
  chunkId: string,
  vector: number[],
  overrides: Partial<VectorRecord> = {},
): VectorRecord => ({
  chunkId,
  documentId: "doc-1",
  userId: ANN,
  embeddingSpace: SPACE,
  vector,
  ...overrides,
});

async function storeError(promise: Promise<unknown>): Promise<VectorStoreError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof VectorStoreError) return error;
    throw error;
  }
  throw new Error("expected a VectorStoreError");
}

export function describeVectorStoreContract(
  name: string,
  setup: () => Promise<VectorStoreSubject>,
): void {
  describe(`VectorStore contract: ${name}`, () => {
    let subject: VectorStoreSubject;
    let store: VectorStore;
    beforeEach(async () => {
      subject = await setup();
      store = subject.store;
    });
    afterEach(async () => {
      await store.close();
      await subject.cleanup();
    });

    const search = (vector: number[], options: Record<string, unknown> = {}) =>
      store.search({ userId: ANN, embeddingSpace: SPACE, vector, ...options });

    it("finds inserted vectors, scored by cosine similarity, closest first", async () => {
      await store.upsert([
        record("c-far", [0, 1, 0]),
        record("c-near", [0.6, 0.8, 0]),
        record("c-same", [2, 0, 0]), // same direction, longer: still cosine 1
      ]);
      const results = await search([1, 0, 0]);
      expect(results.map((r) => r.chunkId)).toEqual(["c-same", "c-near", "c-far"]);
      expect(results[0]?.score).toBeCloseTo(1, 6);
      expect(results[1]?.score).toBeCloseTo(0.6, 6);
      expect(results[2]?.score).toBeCloseTo(0, 6);
      expect(results[0]).toEqual({
        chunkId: "c-same",
        documentId: "doc-1",
        score: expect.any(Number) as unknown,
      });
    });

    it("scores opposite vectors at -1", async () => {
      await store.upsert([record("c-opposite", [-1, 0, 0])]);
      const [result] = await search([1, 0, 0]);
      expect(result?.score).toBeCloseTo(-1, 6);
    });

    it("replaces a vector written again: idempotent writes", async () => {
      await store.upsert([record("c-1", [0, 1, 0])]);
      await store.upsert([record("c-1", [1, 0, 0])]);
      await store.upsert([record("c-1", [1, 0, 0])]);
      const results = await search([1, 0, 0]);
      expect(results).toHaveLength(1);
      expect(results[0]?.score).toBeCloseTo(1, 6);
      expect(await store.listByDocument("doc-1")).toEqual([
        { chunkId: "c-1", documentId: "doc-1", embeddingSpace: SPACE },
      ]);
    });

    it("orders equal scores by chunk ID, every time", async () => {
      await store.upsert([
        record("c-b", [0, 1, 0]),
        record("c-c", [0, 0, 1]),
        record("c-a", [0, 1, 0]),
      ]);
      // All three are at right angles to the query: score 0.
      for (let i = 0; i < 3; i++) {
        expect((await search([1, 0, 0])).map((r) => r.chunkId)).toEqual(["c-a", "c-b", "c-c"]);
      }
    });

    it("returns at most topK, default 5", async () => {
      await store.upsert(Array.from({ length: 8 }, (_, i) => record(`c-${i}`, [1, i / 10, 0])));
      expect(await search([1, 0, 0])).toHaveLength(5);
      const top2 = await search([1, 0, 0], { topK: 2 });
      expect(top2.map((r) => r.chunkId)).toEqual(["c-0", "c-1"]);
    });

    it("drops matches below minScore (inclusive)", async () => {
      await store.upsert([
        record("c-1", [1, 0, 0]),
        record("c-06", [0.6, 0.8, 0]),
        record("c-0", [0, 1, 0]),
      ]);
      expect((await search([1, 0, 0], { minScore: 0.5 })).map((r) => r.chunkId)).toEqual([
        "c-1",
        "c-06",
      ]);
      expect((await search([1, 0, 0], { minScore: 1 })).map((r) => r.chunkId)).toEqual(["c-1"]);
    });

    it("limits a search to the given documents", async () => {
      await store.upsert([
        record("c-1", [1, 0, 0], { documentId: "doc-1" }),
        record("c-2", [1, 0, 0], { documentId: "doc-2" }),
        record("c-3", [1, 0, 0], { documentId: "doc-3" }),
      ]);
      const results = await search([1, 0, 0], { documentIds: ["doc-1", "doc-3"] });
      expect(results.map((r) => r.documentId).sort()).toEqual(["doc-1", "doc-3"]);
    });

    it("returns nothing for an empty document list, never everything", async () => {
      await store.upsert([record("c-1", [1, 0, 0])]);
      expect(await search([1, 0, 0], { documentIds: [] })).toEqual([]);
    });

    it("never returns another user's vectors, even the closest, even by their document ID", async () => {
      await store.upsert([
        record("ann-1", [0.6, 0.8, 0], { userId: ANN, documentId: "ann-doc" }),
        // Bob's chunk is an exact match for the query.
        record("bob-1", [1, 0, 0], { userId: BOB, documentId: "bob-doc" }),
      ]);
      expect((await search([1, 0, 0])).map((r) => r.chunkId)).toEqual(["ann-1"]);
      expect(await search([1, 0, 0], { documentIds: ["bob-doc"] })).toEqual([]);
      expect(
        (await search([1, 0, 0], { documentIds: ["bob-doc", "ann-doc"] })).map((r) => r.chunkId),
      ).toEqual(["ann-1"]);
      const bobs = await store.search({ userId: BOB, embeddingSpace: SPACE, vector: [1, 0, 0] });
      expect(bobs.map((r) => r.chunkId)).toEqual(["bob-1"]);
    });

    it("keeps embedding spaces apart", async () => {
      await store.upsert([
        record("c-1", [1, 0, 0]),
        // The same chunk in another model's space, with other dimensions.
        record("c-1", [1, 0, 0, 0, 0], { embeddingSpace: OTHER_SPACE }),
      ]);
      expect(await search([1, 0, 0])).toHaveLength(1);
      const other = await store.search({
        userId: ANN,
        embeddingSpace: OTHER_SPACE,
        vector: [1, 0, 0, 0, 0],
      });
      expect(other).toHaveLength(1);
      expect(
        await store.search({ userId: ANN, embeddingSpace: "never-used", vector: [1, 0, 0] }),
      ).toEqual([]);
    });

    it("rejects vectors whose dimensions differ from their space, writing nothing", async () => {
      await store.upsert([record("c-1", [1, 0, 0])]);
      const error = await storeError(
        store.upsert([record("c-2", [1, 0, 0]), record("c-3", [1, 0])]),
      );
      expect(error.kind).toBe("dimension_mismatch");
      expect(error.temporary).toBe(false);
      // All or nothing: c-2, though valid, was not written.
      expect((await store.listByDocument("doc-1")).map((k) => k.chunkId)).toEqual(["c-1"]);
      expect((await storeError(search([1, 0]))).kind).toBe("dimension_mismatch");
    });

    it("rejects mixed dimensions within one new space", async () => {
      const error = await storeError(
        store.upsert([record("c-1", [1, 0, 0]), record("c-2", [1, 0])]),
      );
      expect(error.kind).toBe("dimension_mismatch");
      expect(await store.listDocumentIds()).toEqual([]);
    });

    it.each<[string, () => Promise<unknown>]>([
      [
        "an empty user ID",
        () => store.search({ userId: "", embeddingSpace: SPACE, vector: [1, 0, 0] }),
      ],
      [
        "an empty embedding space",
        () => store.search({ userId: ANN, embeddingSpace: " ", vector: [1, 0, 0] }),
      ],
      [
        "a missing user ID",
        () => store.search({ embeddingSpace: SPACE, vector: [1, 0, 0] } as never),
      ],
      ["topK 0", () => search([1, 0, 0], { topK: 0 })],
      ["topK 1000", () => search([1, 0, 0], { topK: 1000 })],
      ["minScore 2", () => search([1, 0, 0], { minScore: 2 })],
      ["a NaN query", () => search([Number.NaN, 0, 0])],
      ["a zero query", () => search([0, 0, 0])],
      ["a record without a user", () => store.upsert([record("c", [1, 0, 0], { userId: "" })])],
      ["a record with Infinity", () => store.upsert([record("c", [Infinity, 0, 0])])],
      ["an empty vector", () => store.upsert([record("c", [])])],
    ])("refuses %s", async (_label, run) => {
      expect((await storeError(run())).kind).toBe("invalid_input");
    });

    it("deletes a document's vectors, in every space", async () => {
      await store.upsert([
        record("c-1", [1, 0, 0]),
        record("c-1", [1, 0, 0, 0], { embeddingSpace: OTHER_SPACE }),
        record("c-2", [1, 0, 0], { documentId: "doc-2" }),
      ]);
      expect(await store.deleteByDocument("doc-1")).toBe(2);
      expect(await store.listByDocument("doc-1")).toEqual([]);
      expect(await store.listDocumentIds()).toEqual(["doc-2"]);
      expect(await store.deleteByDocument("doc-1")).toBe(0);
    });

    it("deletes all but the vectors to keep", async () => {
      await store.upsert([
        record("c-1", [1, 0, 0]),
        record("c-2", [1, 0, 0]),
        record("c-1", [1, 0, 0, 0], { embeddingSpace: OTHER_SPACE }),
      ]);
      const removed = await store.deleteByDocument("doc-1", {
        keep: { embeddingSpace: SPACE, chunkIds: ["c-1"] },
      });
      expect(removed).toBe(2);
      expect(await store.listByDocument("doc-1")).toEqual([
        { chunkId: "c-1", documentId: "doc-1", embeddingSpace: SPACE },
      ]);
    });

    it("lists keys without vectors", async () => {
      await store.upsert([
        record("c-2", [1, 0, 0]),
        record("c-1", [0, 1, 0], { documentId: "doc-2" }),
      ]);
      expect(await store.listByDocument("doc-1")).toEqual([
        { chunkId: "c-2", documentId: "doc-1", embeddingSpace: SPACE },
      ]);
      expect(await store.listDocumentIds()).toEqual(["doc-1", "doc-2"]);
    });

    it("stops when cancelled", async () => {
      const controller = new AbortController();
      controller.abort();
      const { signal } = controller;
      const write = await storeError(store.upsert([record("c-1", [1, 0, 0])], { signal }));
      expect(write).toMatchObject({ kind: "cancelled", temporary: true });
      expect(await store.listDocumentIds()).toEqual([]);
      const query = { userId: ANN, embeddingSpace: SPACE, vector: [1, 0, 0] };
      expect((await storeError(store.search(query, { signal }))).kind).toBe("cancelled");
      expect((await storeError(store.deleteByDocument("doc-1", { signal }))).kind).toBe(
        "cancelled",
      );
    });

    it("refuses to work after close", async () => {
      await store.close();
      expect((await storeError(search([1, 0, 0]))).kind).toBe("closed");
    });

    it("keeps vectors across a reopen, if it persists", async (context) => {
      if (!subject.reopen) {
        context.skip();
        return;
      }
      await store.upsert([record("c-1", [0.6, 0.8, 0])]);
      await store.close();
      store = await subject.reopen();
      const [result] = await search([1, 0, 0]);
      expect(result?.chunkId).toBe("c-1");
      expect(result?.score).toBeCloseTo(0.6, 6);
    });
  });
}
