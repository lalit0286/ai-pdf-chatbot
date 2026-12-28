import type { CancellationSignal } from "../embeddings/provider";
import { dotProduct, normalize, type Vector } from "../embeddings/vector";
import {
  DEFAULT_TOP_K,
  MAX_TOP_K,
  VectorStoreError,
  type VectorMatch,
  type VectorQuery,
  type VectorRecord,
} from "./vector-store";

/**
 * Checks shared by every adapter, so they all refuse the same things with the
 * same errors. Messages contain IDs and counts, never vector values.
 */
const invalid = (message: string) => new VectorStoreError("invalid_input", message);

function requireId(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") throw invalid(`${name} is required`);
  return value;
}

/** A unit-length copy: stores keep normalized vectors, so cosine = dot product. */
export function checkedUnitVector(vector: unknown, name: string): number[] {
  if (!Array.isArray(vector) || vector.length === 0)
    throw invalid(`${name} must be a non-empty list`);
  for (const value of vector as unknown[]) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw invalid(`${name} contains a value that is not a finite number`);
    }
  }
  try {
    return normalize(vector as number[]);
  } catch {
    throw invalid(`${name} is all zeros: it has no direction`);
  }
}

export interface CheckedRecord extends Omit<VectorRecord, "vector"> {
  vector: number[];
}

/**
 * Validates a batch of records and that each space's vectors share one
 * length. `knownDimensions` gives the dimensions already stored per space.
 */
export function checkRecords(
  records: readonly VectorRecord[],
  knownDimensions: (space: string) => number | undefined,
): CheckedRecord[] {
  const list: readonly VectorRecord[] = Array.isArray(records) ? records : [];
  if (list !== records) throw invalid("records must be a list");
  const batch = new Map<string, number>();
  return list.map((record: VectorRecord | null, i) => {
    if (typeof record !== "object" || record === null)
      throw invalid(`records[${i}] is not a record`);
    const chunkId = requireId(record.chunkId, `records[${i}].chunkId`);
    const documentId = requireId(record.documentId, `records[${i}].documentId`);
    const userId = requireId(record.userId, `records[${i}].userId`);
    const embeddingSpace = requireId(record.embeddingSpace, `records[${i}].embeddingSpace`);
    const vector = checkedUnitVector(record.vector, `records[${i}].vector`);
    const expected = knownDimensions(embeddingSpace) ?? batch.get(embeddingSpace);
    if (expected !== undefined && expected !== vector.length) {
      throw new VectorStoreError(
        "dimension_mismatch",
        `records[${i}] has ${vector.length} dimensions; its embedding space has ${expected}`,
      );
    }
    batch.set(embeddingSpace, vector.length);
    return { chunkId, documentId, userId, embeddingSpace, vector };
  });
}

export interface CheckedQuery {
  userId: string;
  embeddingSpace: string;
  vector: number[];
  documentIds: readonly string[] | undefined;
  topK: number;
  minScore: number;
}

export function checkQuery(query: VectorQuery): CheckedQuery {
  if (typeof query !== "object" || query === null) throw invalid("a query is required");
  const userId = requireId(query.userId, "userId");
  const embeddingSpace = requireId(query.embeddingSpace, "embeddingSpace");
  const vector = checkedUnitVector(query.vector, "query vector");
  const topK = query.topK ?? DEFAULT_TOP_K;
  if (!Number.isInteger(topK) || topK < 1 || topK > MAX_TOP_K) {
    throw invalid(`topK must be a whole number from 1 to ${MAX_TOP_K}`);
  }
  const minScore = query.minScore ?? -1;
  if (typeof minScore !== "number" || !Number.isFinite(minScore) || minScore < -1 || minScore > 1) {
    throw invalid("minScore must be a number from -1 to 1");
  }
  let documentIds: readonly string[] | undefined;
  if (query.documentIds !== undefined) {
    if (!Array.isArray(query.documentIds)) throw invalid("documentIds must be a list");
    documentIds = query.documentIds.map((id, i) => requireId(id, `documentIds[${i}]`));
  }
  return { userId, embeddingSpace, vector, documentIds, topK, minScore };
}

/** The interface's ordering: score descending, then chunkId ascending. */
export function compareMatches(a: VectorMatch, b: VectorMatch): number {
  if (a.score !== b.score) return b.score - a.score;
  return a.chunkId < b.chunkId ? -1 : a.chunkId > b.chunkId ? 1 : 0;
}

/**
 * Keeps the best `topK` matches while scanning, in the interface's order.
 * A simple sorted array: for top-K of at most 100, insertion is cheap and
 * easy to read; a heap would only matter for much larger K.
 */
export class TopK {
  private readonly items: VectorMatch[] = [];
  constructor(
    private readonly k: number,
    private readonly minScore: number,
  ) {}

  offer(match: VectorMatch): void {
    if (match.score < this.minScore) return;
    const worst = this.items[this.items.length - 1];
    if (this.items.length === this.k && worst && compareMatches(match, worst) >= 0) return;
    let i = this.items.length;
    while (i > 0 && compareMatches(match, this.items[i - 1] as VectorMatch) < 0) i--;
    this.items.splice(i, 0, match);
    if (this.items.length > this.k) this.items.pop();
  }

  results(): VectorMatch[] {
    return [...this.items];
  }
}

/**
 * Cosine similarity of two UNIT vectors, which is just their dot product
 * (cos = a·b / (‖a‖‖b‖) and both lengths are 1). Uses Phase 6's dotProduct;
 * clamped because float rounding can step just past ±1.
 */
export function unitCosine(a: Vector, b: Vector): number {
  return Math.min(1, Math.max(-1, dotProduct(a, b)));
}

export function throwIfCancelled(signal: CancellationSignal | undefined): void {
  if (signal?.aborted)
    throw new VectorStoreError("cancelled", "the vector store operation was cancelled");
}

/**
 * Runs synchronous store code as a promise, so a failure always arrives as a
 * rejection (never a synchronous throw from an async-looking method).
 */
export function settle<T>(work: () => T): Promise<T> {
  try {
    return Promise.resolve(work());
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}
