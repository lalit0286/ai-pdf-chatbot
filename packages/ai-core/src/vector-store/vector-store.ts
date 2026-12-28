import type { CancellationSignal } from "../embeddings/provider";

/**
 * The vector-store interface. apps/api implements it (in memory for tests,
 * a local SQLite file for development); any real vector database is one more
 * adapter that passes the same contract tests (docs/adding-a-vector-store.md).
 *
 * What it stores is deliberately small: which chunk a vector belongs to, whose
 * it is, which embedding space it is in, and the vector. Never the chunk's
 * text: PostgreSQL is the source of truth for that, and for who owns what.
 */
export interface VectorRecord {
  chunkId: string;
  documentId: string;
  /** Owner of the document. Every search is limited to one user. */
  userId: string;
  /** See embeddingSpaceId(): vectors are only compared within one space. */
  embeddingSpace: string;
  vector: readonly number[];
}

/**
 * A search, always for one user in one embedding space: both are required
 * by the type and checked at run time, so "search everything" cannot be
 * expressed.
 */
export interface VectorQuery {
  userId: string;
  embeddingSpace: string;
  vector: readonly number[];
  /**
   * Only these documents. Omitted: all of the user's documents. An EMPTY list
   * means "no documents" and returns nothing, never everything. Documents of
   * other users in the list are simply never matched.
   */
  documentIds?: readonly string[];
  /** Most matches to return, 1 to MAX_TOP_K. Default DEFAULT_TOP_K. */
  topK?: number;
  /** Only matches scoring at least this (inclusive), from -1 to 1. */
  minScore?: number;
}

/**
 * One result.
 *
 * `score` is the COSINE SIMILARITY between the query and the stored vector:
 * from -1 to 1, higher is closer, 1 is the same direction. Results are
 * ordered by score, highest first; equal scores by chunkId ascending, so the
 * same query always gives the same order. Adapters whose database reports a
 * distance (Chroma, pgvector's `<=>`: distance = 1 - similarity) or a
 * negative inner product (pgvector's `<#>`) must convert to this.
 */
export interface VectorMatch {
  chunkId: string;
  documentId: string;
  score: number;
}

/** Identifies a stored vector without its numbers. */
export interface StoredVectorKey {
  chunkId: string;
  documentId: string;
  embeddingSpace: string;
}

export interface StoreOptions {
  /** Checked between steps; an operation already inside the database finishes. */
  signal?: CancellationSignal;
}

export interface DeleteOptions extends StoreOptions {
  /**
   * Keep these vectors and delete the rest of the document's: the vectors of
   * these chunk IDs in this embedding space. Used to remove stale vectors
   * (old chunks, an old model) without paying again for the current ones.
   */
  keep?: { embeddingSpace: string; chunkIds: readonly string[] };
}

export const DEFAULT_TOP_K = 5;
export const MAX_TOP_K = 100;

export interface VectorStore {
  /** "memory", "sqlite", …: for logs. */
  readonly kind: string;
  /**
   * Inserts the records, replacing any with the same (chunkId, embeddingSpace):
   * writing the same records twice leaves one copy. All of one space must
   * have the same dimensions; a mismatch rejects the whole call and writes
   * nothing. All or nothing.
   */
  upsert(records: readonly VectorRecord[], options?: StoreOptions): Promise<void>;
  search(query: VectorQuery, options?: StoreOptions): Promise<VectorMatch[]>;
  /** Deletes a document's vectors (all spaces, or all but `keep`). Returns how many. */
  deleteByDocument(documentId: string, options?: DeleteOptions): Promise<number>;
  /** The document's stored vectors, keys only. */
  listByDocument(documentId: string, options?: StoreOptions): Promise<StoredVectorKey[]>;
  /** Every document ID with at least one vector: for finding orphans. */
  listDocumentIds(options?: StoreOptions): Promise<string[]>;
  close(): Promise<void>;
}

export type VectorStoreErrorKind =
  /** Bad arguments: empty IDs, non-finite numbers, topK out of range. */
  | "invalid_input"
  /** A vector's length differs from its embedding space's. */
  | "dimension_mismatch"
  /** The store cannot be reached or is busy: try again later. */
  | "unavailable"
  | "cancelled"
  | "closed";

const TEMPORARY: ReadonlySet<VectorStoreErrorKind> = new Set(["unavailable", "cancelled"]);

export class VectorStoreError extends Error {
  readonly temporary: boolean;
  constructor(
    readonly kind: VectorStoreErrorKind,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "VectorStoreError";
    this.temporary = TEMPORARY.has(kind);
  }
}

export function isTemporaryVectorStoreError(error: unknown): boolean {
  return error instanceof VectorStoreError && error.temporary;
}
