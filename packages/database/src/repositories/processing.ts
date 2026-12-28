// Background processing of documents: claiming a document for a worker,
// saving its chunks, failing it, requeueing it, and finding documents a dead
// worker left behind. Job-queue details stay in apps/api: the functions that
// must queue a job in the same transaction take a callback that receives the
// transaction.
import type { DatabaseClient, TransactionClient } from "../client";
import type { DocumentChunk, Prisma } from "../generated/prisma/client";

export interface ClaimedDocument {
  id: string;
  userId: string;
  storageKey: string;
  /** Including this one. */
  processingAttempts: number;
}

/**
 * Marks the document as being processed and counts the attempt. Null when
 * there is nothing to do: the document was deleted, or is no longer waiting
 * (already extracted, or failed). A document still PROCESSING is claimed
 * again: that is the retry of a run whose worker died.
 */
export async function claimDocumentForProcessing(
  db: DatabaseClient,
  documentId: string,
): Promise<ClaimedDocument | null> {
  const [claimed] = await db.document.updateManyAndReturn({
    where: { id: documentId, status: { in: ["PENDING", "PROCESSING"] } },
    data: {
      status: "PROCESSING",
      processingAttempts: { increment: 1 },
      processingStartedAt: new Date(),
      processingError: null,
    },
    select: { id: true, userId: true, storageKey: true, processingAttempts: true },
  });
  return claimed ?? null;
}

export interface NewChunk {
  chunkIndex: number;
  pageNumber: number;
  content: string;
  startOffset: number;
  endOffset: number;
  length: number;
  overlap: number;
}

export interface ExtractionResult {
  pageCount: number;
  chunks: NewChunk[];
  /** Stored as is: { size, overlap, lengthUnit, version }. */
  chunkingSettings: Prisma.InputJsonObject;
}

/** "gone": deleted meanwhile. "superseded": no longer PROCESSING (say, deleted and failed). */
export type SaveResult = "saved" | "gone" | "superseded";

/**
 * Replaces the document's chunks and marks it EXTRACTED, in one transaction.
 *
 * - Idempotent: whatever chunks an earlier run saved are deleted first, so
 *   running a job twice leaves one correct set.
 * - The row is locked first, so a concurrent delete either happens before
 *   (and this saves nothing) or waits until this commits (and the cascade
 *   then removes the chunks too). Never chunks without a document.
 * - Two runs for the same document serialise on that lock; the second
 *   simply replaces the first's identical chunks.
 * - `afterSave` queues the embedding job in the same transaction, so an
 *   EXTRACTED document always has one (or the recovery sweep adds it).
 */
export function saveExtraction(
  db: DatabaseClient,
  documentId: string,
  { pageCount, chunks, chunkingSettings }: ExtractionResult,
  /** Runs in the same transaction once the chunks are saved: queues the embedding. */
  afterSave?: (tx: TransactionClient) => Promise<void>,
): Promise<SaveResult> {
  return db.$transaction(
    async (tx) => {
      const [row] = await tx.$queryRaw<{ status: string }[]>`
        SELECT status::text AS status FROM documents WHERE id = ${documentId}::uuid FOR UPDATE`;
      if (!row) return "gone";
      if (row.status !== "PROCESSING") return "superseded";

      await tx.documentChunk.deleteMany({ where: { documentId } });
      if (chunks.length > 0) {
        await tx.documentChunk.createMany({
          data: chunks.map((chunk) => ({ ...chunk, documentId })),
        });
      }
      await tx.document.update({
        where: { id: documentId },
        data: {
          status: "EXTRACTED",
          pageCount,
          chunkingSettings,
          processedAt: new Date(),
          processingError: null,
          // New chunks have new IDs: whatever was embedded before no longer
          // describes them. The embedder removes the old vectors.
          embeddingSpace: null,
          embeddedAt: null,
          embeddingAttempts: 0,
        },
      });
      await afterSave?.(tx);
      return "saved";
    },
    // Large documents insert many chunks: allow more than the 5 s default.
    { timeout: 60_000 },
  );
}

/**
 * Marks a document FAILED with a message the user may see. Only while it is
 * waiting or processing: never overwrites a document that finished, or one
 * that was deleted. Returns whether it changed anything.
 */
export async function markDocumentFailed(
  db: DatabaseClient,
  documentId: string,
  processingError: string,
  extra: { pageCount?: number } = {},
): Promise<boolean> {
  const { count } = await db.document.updateMany({
    where: { id: documentId, status: { in: ["PENDING", "PROCESSING"] } },
    data: { status: "FAILED", processingError, ...extra },
  });
  return count > 0;
}

export type RequeueResult = "requeued" | "already_queued" | "not_failed" | "not_found";

/** Where a retried document starts again. */
export type RetryStage = "extract" | "embed";

/**
 * Sends a FAILED document back to the queue, for its owner only. A document
 * that failed while embedding still has its chunks: it goes back to
 * EXTRACTED and only the embedding runs again (vectors already stored are
 * kept). Otherwise it goes back to PENDING and is extracted again.
 *
 * The status change and the job are written in one transaction (`enqueue`
 * receives it, and the stage). A second call while the first is queued or
 * running is a harmless no-op ("already_queued"), so a double click starts
 * one run, not two.
 */
export function requeueFailedDocument(
  db: DatabaseClient,
  userId: string,
  documentId: string,
  enqueue: (tx: TransactionClient, stage: RetryStage) => Promise<void>,
): Promise<RequeueResult> {
  return db.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status::text AS status FROM documents
      WHERE id = ${documentId}::uuid AND user_id = ${userId}::uuid FOR UPDATE`;
    if (!row) return "not_found";
    if (row.status !== "FAILED") {
      return ["PENDING", "PROCESSING", "EXTRACTED", "EMBEDDING"].includes(row.status)
        ? "already_queued"
        : "not_failed";
    }
    const hasChunks = (await tx.documentChunk.count({ where: { documentId } })) > 0;
    await tx.document.update({
      where: { id: documentId },
      data: hasChunks
        ? { status: "EXTRACTED", processingError: null, embeddingAttempts: 0 }
        : { status: "PENDING", processingError: null, processingAttempts: 0 },
    });
    await enqueue(tx, hasChunks ? "embed" : "extract");
    return "requeued";
  });
}

/**
 * Documents that should be processing but may have no live job: PENDING for
 * longer than `pendingFor` (a lost job, or uploaded before Phase 5), or
 * PROCESSING since longer than `processingFor` (its worker died). The caller
 * queues them again; the queue drops duplicates of a job that is alive.
 */
export async function findUnfinishedDocuments(
  db: DatabaseClient,
  { olderThan, processingFor, limit }: { olderThan: Date; processingFor: Date; limit: number },
): Promise<string[]> {
  const rows = await db.document.findMany({
    where: {
      OR: [
        { status: "PENDING", updatedAt: { lt: olderThan } },
        { status: "PROCESSING", processingStartedAt: { lt: processingFor } },
      ],
    },
    orderBy: { createdAt: "asc" },
    take: limit,
    select: { id: true },
  });
  return rows.map((row) => row.id);
}

export interface ChunkPage {
  items: DocumentChunk[];
  total: number;
}

/** The document's chunks in order, a page at a time. Null if not the user's document. */
export async function listChunks(
  db: DatabaseClient,
  userId: string,
  documentId: string,
  { page, pageSize }: { page: number; pageSize: number },
): Promise<ChunkPage | null> {
  const owned = await db.document.findUnique({
    where: { id_userId: { id: documentId, userId } },
    select: { id: true },
  });
  if (!owned) return null;
  const [items, total] = await db.$transaction([
    db.documentChunk.findMany({
      where: { documentId },
      orderBy: { chunkIndex: "asc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    db.documentChunk.count({ where: { documentId } }),
  ]);
  return { items, total };
}
