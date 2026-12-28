// The embedding stage (Phase 7): EXTRACTED -> EMBEDDING -> READY.
//
// The vectors themselves live in the vector store, not here. PostgreSQL keeps
// the truth about documents and chunks, plus which embedding space each READY
// document was indexed in. Everything that has to stay in step with a job
// takes a callback that receives the transaction, like processing.ts.
import type { DatabaseClient, TransactionClient } from "../client";

/** IDs from outside (the vector store, a command line) are checked before a uuid column sees them. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ClaimedForEmbedding {
  id: string;
  userId: string;
  /** Including this one. */
  embeddingAttempts: number;
}

/**
 * Marks the document EMBEDDING and counts the run. Null when there is nothing
 * to do: deleted, or neither waiting (EXTRACTED) nor already embedding (a run
 * whose worker died, or the retry of a temporary failure).
 */
export async function claimDocumentForEmbedding(
  db: DatabaseClient,
  documentId: string,
): Promise<ClaimedForEmbedding | null> {
  const [claimed] = await db.document.updateManyAndReturn({
    where: { id: documentId, status: { in: ["EXTRACTED", "EMBEDDING"] } },
    data: {
      status: "EMBEDDING",
      embeddingAttempts: { increment: 1 },
      embeddingStartedAt: new Date(),
      processingError: null,
    },
    select: { id: true, userId: true, embeddingAttempts: true },
  });
  return claimed ?? null;
}

export interface ChunkToEmbed {
  id: string;
  chunkIndex: number;
  pageNumber: number;
  content: string;
}

/** The document's chunks in order, with their text, for embedding. */
export function listChunksToEmbed(db: DatabaseClient, documentId: string): Promise<ChunkToEmbed[]> {
  return db.documentChunk.findMany({
    where: { documentId },
    orderBy: { chunkIndex: "asc" },
    select: { id: true, chunkIndex: true, pageNumber: true, content: true },
  });
}

/**
 * Records that a run stored more vectors: resets the attempt count and the
 * start time. Attempts then count runs since the last progress, so a large
 * document that a free tier's rate limit slows to a crawl keeps going as
 * long as each run gets somewhere, and the recovery sweep's "stuck" clock
 * starts again.
 */
export async function noteEmbeddingProgress(db: DatabaseClient, documentId: string): Promise<void> {
  await db.document.updateMany({
    where: { id: documentId, status: "EMBEDDING" },
    data: { embeddingAttempts: 1, embeddingStartedAt: new Date() },
  });
}

/**
 * Checked between batches: "embedding" to go on, "gone" if the document was
 * deleted, "changed" if it is no longer EMBEDDING (failed, taken back).
 */
export async function embeddingState(
  db: DatabaseClient,
  documentId: string,
): Promise<"embedding" | "gone" | "changed"> {
  const row = await db.document.findUnique({ where: { id: documentId }, select: { status: true } });
  if (!row) return "gone";
  return row.status === "EMBEDDING" ? "embedding" : "changed";
}

/**
 * "gone": deleted meanwhile, so the caller must delete what it stored.
 * "superseded": no longer EMBEDDING, or its chunks changed.
 */
export type FinishEmbeddingResult = "ready" | "gone" | "superseded";

/**
 * Marks the document READY in `embeddingSpace`, once the caller has checked
 * that every chunk in `chunkIds` has a vector. The row is locked and the
 * chunks compared inside the transaction, so READY always describes the
 * chunks that exist, and a delete either happened before (the caller then
 * removes the vectors) or waits until this commits (and its cleanup job
 * removes them).
 */
export function finishEmbedding(
  db: DatabaseClient,
  documentId: string,
  { embeddingSpace, chunkIds }: { embeddingSpace: string; chunkIds: readonly string[] },
): Promise<FinishEmbeddingResult> {
  return db.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status::text AS status FROM documents WHERE id = ${documentId}::uuid FOR UPDATE`;
    if (!row) return "gone";
    if (row.status !== "EMBEDDING") return "superseded";
    const current = await tx.documentChunk.findMany({
      where: { documentId },
      select: { id: true },
    });
    const expected = new Set(chunkIds);
    if (current.length !== expected.size || current.some((chunk) => !expected.has(chunk.id))) {
      return "superseded";
    }
    await tx.document.update({
      where: { id: documentId },
      data: { status: "READY", embeddingSpace, embeddedAt: new Date(), processingError: null },
    });
    return "ready";
  });
}

/**
 * Marks a document FAILED during embedding, with a message the user may see.
 * Only while EXTRACTED or EMBEDDING. With `dropChunks` (the chunks are too
 * long for the model) the chunks are deleted too, so a retry extracts the
 * file again with the current chunk size instead of failing the same way.
 */
export function markEmbeddingFailed(
  db: DatabaseClient,
  documentId: string,
  processingError: string,
  { dropChunks = false }: { dropChunks?: boolean } = {},
): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const { count } = await tx.document.updateMany({
      where: { id: documentId, status: { in: ["EXTRACTED", "EMBEDDING"] } },
      data: { status: "FAILED", processingError },
    });
    if (count > 0 && dropChunks) await tx.documentChunk.deleteMany({ where: { documentId } });
    return count > 0;
  });
}

/**
 * Documents whose embedding should be running but may have no job: EXTRACTED
 * for longer than `olderThan` (a lost job, or extracted before Phase 7), or
 * EMBEDDING since before `embeddingFor` (its worker died).
 */
export async function findDocumentsToEmbed(
  db: DatabaseClient,
  { olderThan, embeddingFor, limit }: { olderThan: Date; embeddingFor: Date; limit: number },
): Promise<string[]> {
  const rows = await db.document.findMany({
    where: {
      OR: [
        { status: "EXTRACTED", updatedAt: { lt: olderThan } },
        { status: "EMBEDDING", embeddingStartedAt: { lt: embeddingFor } },
      ],
    },
    orderBy: { createdAt: "asc" },
    take: limit,
    select: { id: true },
  });
  return rows.map((row) => row.id);
}

/**
 * READY documents embedded in another space than `embeddingSpace` (another
 * model, dimensions or instruction): they need reindexing.
 */
export async function findDocumentsInOtherSpace(
  db: DatabaseClient,
  embeddingSpace: string,
  limit: number,
): Promise<string[]> {
  const rows = await db.document.findMany({
    where: {
      status: "READY",
      OR: [{ embeddingSpace: null }, { embeddingSpace: { not: embeddingSpace } }],
    },
    orderBy: { createdAt: "asc" },
    take: limit,
    select: { id: true },
  });
  return rows.map((row) => row.id);
}

// --- reindex and consistency check -------------------------------------------

export interface IndexedDocument {
  id: string;
  userId: string;
  filename: string;
  status: string;
  /** Null until the document first became READY. */
  embeddingSpace: string | null;
  chunkCount: number;
}

/**
 * Documents that have chunks (or are READY), one or all, for the reindex and
 * check commands. Ordered by ID, a page at a time after `after`.
 */
export async function listIndexedDocuments(
  db: DatabaseClient,
  { documentId, after, limit }: { documentId?: string; after?: string; limit: number },
): Promise<IndexedDocument[]> {
  const rows = await db.document.findMany({
    where: {
      ...(documentId ? { id: documentId } : {}),
      ...(after ? { id: { gt: after } } : {}),
      OR: [{ status: "READY" }, { chunks: { some: {} } }],
    },
    orderBy: { id: "asc" },
    take: limit,
    select: {
      id: true,
      userId: true,
      filename: true,
      status: true,
      embeddingSpace: true,
      _count: { select: { chunks: true } },
    },
  });
  return rows.map(({ _count, ...row }) => ({ ...row, chunkCount: _count.chunks }));
}

/** The IDs of the document's chunks. */
export async function listChunkIds(db: DatabaseClient, documentId: string): Promise<string[]> {
  const rows = await db.documentChunk.findMany({
    where: { documentId },
    orderBy: { chunkIndex: "asc" },
    select: { id: true },
  });
  return rows.map((row) => row.id);
}

/** Which of `documentIds` still exist. */
export async function existingDocumentIds(
  db: DatabaseClient,
  documentIds: readonly string[],
): Promise<Set<string>> {
  // Vector-store IDs are not trusted to be UUIDs: compare as text, so a
  // malformed one counts as missing instead of failing the query.
  const rows =
    documentIds.length === 0
      ? []
      : await db.$queryRaw<{ id: string }[]>`
          SELECT id::text AS id FROM documents WHERE id::text = ANY(${[...documentIds]}::text[])`;
  return new Set(rows.map((row) => row.id));
}

export type QueueForEmbeddingResult = "queued" | "busy" | "not_indexable" | "not_found";

/**
 * Sends a document back to EXTRACTED and queues its embedding, in one
 * transaction (`enqueue` receives it): the reindex command. Allowed from
 * READY, FAILED (with chunks) and EXTRACTED; refused while it is being
 * extracted or embedded ("busy"), so a reindex never races a running job.
 */
export function queueForEmbedding(
  db: DatabaseClient,
  documentId: string,
  enqueue: (tx: TransactionClient) => Promise<void>,
): Promise<QueueForEmbeddingResult> {
  return db.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status::text AS status FROM documents WHERE id = ${documentId}::uuid FOR UPDATE`;
    if (!row) return "not_found";
    if (row.status === "PENDING" || row.status === "PROCESSING" || row.status === "EMBEDDING") {
      return "busy";
    }
    const chunks = await tx.documentChunk.count({ where: { documentId } });
    if (chunks === 0) return "not_indexable";
    await tx.document.update({
      where: { id: documentId },
      data: { status: "EXTRACTED", embeddingAttempts: 0, processingError: null },
    });
    await enqueue(tx);
    return "queued";
  });
}

// --- retrieval (Phase 8) and the vectors:search tool -------------------------

export interface DocumentForSearch {
  id: string;
  filename: string;
  status: string;
  embeddingSpace: string | null;
}

/** Most documents one search looks at: far more than one person reads at once. */
export const SEARCH_DOCUMENT_LIMIT = 1000;

/**
 * The user's documents, any status: all of them (newest first, at most
 * SEARCH_DOCUMENT_LIMIT) or those in `documentIds`. Other users' IDs simply
 * match nothing, so the caller can tell "not yours or missing" from "not
 * ready". The caller searches only the READY ones in the configured
 * embedding space and reports the others.
 */
export function listDocumentsForSearch(
  db: DatabaseClient,
  userId: string,
  documentIds?: readonly string[],
): Promise<DocumentForSearch[]> {
  const ids = documentIds?.filter((id) => UUID.test(id));
  return db.document.findMany({
    where: { userId, ...(ids ? { id: { in: ids } } : {}) },
    orderBy: { createdAt: "desc" },
    take: SEARCH_DOCUMENT_LIMIT,
    select: { id: true, filename: true, status: true, embeddingSpace: true },
  });
}

export interface ChunkForUser {
  chunkId: string;
  documentId: string;
  filename: string;
  pageNumber: number;
  chunkIndex: number;
  startOffset: number;
  endOffset: number;
  content: string;
}

/**
 * The given chunks, only those in the user's own documents. A vector store
 * result is turned into text through this, so even a wrong match from the
 * store could never show another user's text.
 */
export function findChunksForUser(
  db: DatabaseClient,
  userId: string,
  chunkIds: readonly string[],
): Promise<ChunkForUser[]> {
  // IDs from the vector store are not trusted to be UUIDs.
  const ids = chunkIds.filter((id) => UUID.test(id));
  if (ids.length === 0) return Promise.resolve([]);
  return db.documentChunk
    .findMany({
      where: { id: { in: ids }, document: { userId } },
      select: {
        id: true,
        documentId: true,
        pageNumber: true,
        chunkIndex: true,
        startOffset: true,
        endOffset: true,
        content: true,
        document: { select: { filename: true } },
      },
    })
    .then((rows) =>
      rows.map(({ document, id, ...row }) => ({
        ...row,
        chunkId: id,
        filename: document.filename,
      })),
    );
}
