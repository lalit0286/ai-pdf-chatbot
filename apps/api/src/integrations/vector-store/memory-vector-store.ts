import {
  checkQuery,
  checkRecords,
  settle,
  throwIfCancelled,
  TopK,
  unitCosine,
  VectorStoreError,
  type CheckedRecord,
  type DeleteOptions,
  type StoredVectorKey,
  type StoreOptions,
  type VectorMatch,
  type VectorQuery,
  type VectorRecord,
  type VectorStore,
} from "@pdf-chat/ai-core";

/**
 * FOR AUTOMATED TESTS ONLY: everything is lost when the process ends, and
 * the API and the worker (separate processes) would each see their own
 * empty store. Configuration refuses it unless NODE_ENV=test.
 *
 * The simplest correct VectorStore: a Map, scanned in full for each search.
 * It is also the reference the other adapters are compared against.
 */
export class MemoryVectorStore implements VectorStore {
  readonly kind = "memory";
  /** Key: embeddingSpace + NUL + chunkId. */
  private readonly records = new Map<string, CheckedRecord>();
  private readonly dimensions = new Map<string, number>();
  private closed = false;

  private open(options?: StoreOptions): void {
    if (this.closed) throw new VectorStoreError("closed", "the vector store is closed");
    throwIfCancelled(options?.signal);
  }

  upsert(records: readonly VectorRecord[], options?: StoreOptions): Promise<void> {
    return settle(() => {
      this.open(options);
      // Validate everything before writing anything: all or nothing.
      const checked = checkRecords(records, (space) => this.dimensions.get(space));
      for (const record of checked) {
        this.dimensions.set(record.embeddingSpace, record.vector.length);
        this.records.set(`${record.embeddingSpace}\u0000${record.chunkId}`, record);
      }
      return;
    });
  }

  search(query: VectorQuery, options?: StoreOptions): Promise<VectorMatch[]> {
    return settle(() => {
      this.open(options);
      const q = checkQuery(query);
      if (q.documentIds?.length === 0) return [];
      const expected = this.dimensions.get(q.embeddingSpace);
      if (expected === undefined) return [];
      if (expected !== q.vector.length) {
        throw new VectorStoreError(
          "dimension_mismatch",
          `the query has ${q.vector.length} dimensions; its embedding space has ${expected}`,
        );
      }
      const documents = q.documentIds && new Set(q.documentIds);
      const best = new TopK(q.topK, q.minScore);
      for (const record of this.records.values()) {
        // The user and space filters come first: other users' vectors are
        // never even scored.
        if (record.userId !== q.userId || record.embeddingSpace !== q.embeddingSpace) continue;
        if (documents && !documents.has(record.documentId)) continue;
        best.offer({
          chunkId: record.chunkId,
          documentId: record.documentId,
          score: unitCosine(q.vector, record.vector),
        });
      }
      return best.results();
    });
  }

  deleteByDocument(documentId: string, options?: DeleteOptions): Promise<number> {
    return settle(() => {
      this.open(options);
      const keep = options?.keep;
      const kept = keep && new Set(keep.chunkIds);
      let deleted = 0;
      for (const [key, record] of this.records) {
        if (record.documentId !== documentId) continue;
        if (kept && record.embeddingSpace === keep.embeddingSpace && kept.has(record.chunkId))
          continue;
        this.records.delete(key);
        deleted++;
      }
      return deleted;
    });
  }

  listByDocument(documentId: string, options?: StoreOptions): Promise<StoredVectorKey[]> {
    return settle(() => {
      this.open(options);
      const keys = [...this.records.values()]
        .filter((record) => record.documentId === documentId)
        .map(({ chunkId, embeddingSpace }) => ({ chunkId, documentId, embeddingSpace }))
        .sort((a, b) => (a.chunkId < b.chunkId ? -1 : a.chunkId > b.chunkId ? 1 : 0));
      return keys;
    });
  }

  listDocumentIds(options?: StoreOptions): Promise<string[]> {
    return settle(() => {
      this.open(options);
      const ids = new Set([...this.records.values()].map((record) => record.documentId));
      return [...ids].sort();
    });
  }

  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}
