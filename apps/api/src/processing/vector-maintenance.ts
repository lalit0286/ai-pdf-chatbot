// The reindex and check commands' logic, kept apart from their command lines
// so tests can run it. Both report first and change nothing unless asked.
import { estimateTokens, type VectorStore } from "@pdf-chat/ai-core";
import {
  listChunkIds,
  listChunksToEmbed,
  listIndexedDocuments,
  queueForEmbedding,
  type DatabaseClient,
  type IndexedDocument,
  type QueueForEmbeddingResult,
} from "@pdf-chat/database";
import type { JobQueue } from "../jobs/job-queue";
import { findOrphanedVectorDocuments } from "./vector-cleanup";

const PAGE = 200;

/** Every indexed document (READY, or with chunks), or one, a page at a time. */
async function* indexedDocuments(
  db: DatabaseClient,
  documentId: string | undefined,
): AsyncGenerator<IndexedDocument> {
  let after: string | undefined;
  for (;;) {
    const page = await listIndexedDocuments(db, {
      ...(documentId && { documentId }),
      ...(after && { after }),
      limit: PAGE,
    });
    yield* page;
    const last = page.at(-1);
    if (!last || page.length < PAGE) return;
    after = last.id;
  }
}

// --- reindex -----------------------------------------------------------------

export type ReindexAction = "embed" | "up_to_date" | "busy";

export interface ReindexItem {
  documentId: string;
  userId: string;
  filename: string;
  status: string;
  embeddingSpace: string | null;
  chunks: number;
  /** Chunks that would be sent to the provider. */
  toEmbed: number;
  /** Rough input tokens for those, formatting included. */
  estimatedTokens: number;
  action: ReindexAction;
}

export interface ReindexPlan {
  embeddingSpace: string;
  force: boolean;
  items: ReindexItem[];
  totals: { documents: number; chunks: number; estimatedTokens: number };
}

/**
 * What a reindex would send: for each document, the chunks without a vector
 * in `embeddingSpace` (all of them with `force`), and their tokens. READY
 * documents already complete in this space are "up_to_date"; documents
 * being extracted or embedded right now are "busy" and left alone.
 */
export async function planReindex({
  db,
  store,
  embeddingSpace,
  formatDocument = (text) => text,
  documentId,
  force = false,
}: {
  db: DatabaseClient;
  store: VectorStore;
  embeddingSpace: string;
  /** How the provider prepares a chunk (a task prefix, say), for the token estimate. */
  formatDocument?: (text: string) => string;
  documentId?: string;
  force?: boolean;
}): Promise<ReindexPlan> {
  const items: ReindexItem[] = [];
  for await (const doc of indexedDocuments(db, documentId)) {
    const base = {
      documentId: doc.id,
      userId: doc.userId,
      filename: doc.filename,
      status: doc.status,
      embeddingSpace: doc.embeddingSpace,
      chunks: doc.chunkCount,
    };
    if (doc.status === "PENDING" || doc.status === "PROCESSING" || doc.status === "EMBEDDING") {
      items.push({ ...base, toEmbed: 0, estimatedTokens: 0, action: "busy" });
      continue;
    }
    const chunks = await listChunksToEmbed(db, doc.id);
    const stored = force
      ? new Set<string>()
      : new Set(
          (await store.listByDocument(doc.id))
            .filter((key) => key.embeddingSpace === embeddingSpace)
            .map((key) => key.chunkId),
        );
    const missing = chunks.filter((chunk) => !stored.has(chunk.id));
    const complete =
      doc.status === "READY" && doc.embeddingSpace === embeddingSpace && missing.length === 0;
    items.push({
      ...base,
      toEmbed: complete ? 0 : missing.length,
      estimatedTokens: complete
        ? 0
        : missing.reduce((sum, chunk) => sum + estimateTokens(formatDocument(chunk.content)), 0),
      action: complete ? "up_to_date" : "embed",
    });
  }
  const queued = items.filter((item) => item.action === "embed");
  return {
    embeddingSpace,
    force,
    items,
    totals: {
      documents: queued.length,
      chunks: queued.reduce((sum, item) => sum + item.toEmbed, 0),
      estimatedTokens: queued.reduce((sum, item) => sum + item.estimatedTokens, 0),
    },
  };
}

/**
 * Carries out a plan: each "embed" document goes back to EXTRACTED with its
 * embedding job, in one transaction. With `force`, its vectors are deleted
 * first, so every chunk is embedded again. The worker does the embedding;
 * the document is READY again once every vector is stored.
 */
export async function applyReindex(
  {
    db,
    store,
    queue,
  }: { db: DatabaseClient; store: VectorStore; queue: Pick<JobQueue, "enqueueEmbedding"> },
  plan: ReindexPlan,
): Promise<Record<QueueForEmbeddingResult, number>> {
  const results: Record<QueueForEmbeddingResult, number> = {
    queued: 0,
    busy: 0,
    not_indexable: 0,
    not_found: 0,
  };
  for (const item of plan.items) {
    if (item.action !== "embed") continue;
    if (plan.force) await store.deleteByDocument(item.documentId);
    const result = await queueForEmbedding(db, item.documentId, async (tx) => {
      await queue.enqueueEmbedding(item.documentId, tx);
    });
    results[result] += 1;
  }
  return results;
}

// --- check -------------------------------------------------------------------

export interface CheckReport {
  /** READY documents looked at. */
  checked: number;
  /** READY, but some chunks have no vector in the document's embedding space. */
  missingVectors: { documentId: string; filename: string; chunks: number; missing: number }[];
  /** READY in an embedding space other than the configured one. */
  needsReindex: { documentId: string; filename: string; embeddingSpace: string | null }[];
  /**
   * Vectors of READY documents that match no current chunk, or sit in
   * another embedding space than the document's.
   */
  staleVectors: { documentId: string; count: number; keepSpace: string; keepChunkIds: string[] }[];
  /** Documents that exist only in the vector store. */
  orphanDocuments: string[];
}

/**
 * Compares PostgreSQL (the truth about documents and chunks) with the vector
 * store. Documents still being processed are skipped: partial vectors are
 * normal there, and the embedder resolves them.
 */
export async function checkVectors({
  db,
  store,
  embeddingSpace,
}: {
  db: DatabaseClient;
  store: VectorStore;
  /** The configured provider's space; without one, nothing is "needs reindex". */
  embeddingSpace?: string | undefined;
}): Promise<CheckReport> {
  const report: CheckReport = {
    checked: 0,
    missingVectors: [],
    needsReindex: [],
    staleVectors: [],
    orphanDocuments: [],
  };
  for await (const doc of indexedDocuments(db, undefined)) {
    if (doc.status !== "READY") continue;
    report.checked += 1;
    const space = doc.embeddingSpace ?? "";
    if (embeddingSpace !== undefined && doc.embeddingSpace !== embeddingSpace) {
      report.needsReindex.push({
        documentId: doc.id,
        filename: doc.filename,
        embeddingSpace: doc.embeddingSpace,
      });
    }
    const chunkIds = await listChunkIds(db, doc.id);
    const current = new Set(chunkIds);
    const keys = await store.listByDocument(doc.id);
    const present = new Set(
      keys.filter((key) => key.embeddingSpace === space).map((key) => key.chunkId),
    );
    const missing = chunkIds.filter((id) => !present.has(id)).length;
    if (missing > 0) {
      report.missingVectors.push({
        documentId: doc.id,
        filename: doc.filename,
        chunks: chunkIds.length,
        missing,
      });
    }
    const stale = keys.filter((key) => key.embeddingSpace !== space || !current.has(key.chunkId));
    if (stale.length > 0) {
      report.staleVectors.push({
        documentId: doc.id,
        count: stale.length,
        keepSpace: space,
        keepChunkIds: chunkIds,
      });
    }
  }
  report.orphanDocuments = await findOrphanedVectorDocuments(db, store);
  return report;
}

/** Deletes orphaned and stale vectors. Missing ones need a reindex instead. */
export async function applyCheck(
  store: VectorStore,
  report: CheckReport,
): Promise<{ orphanVectors: number; staleVectors: number }> {
  let orphanVectors = 0;
  for (const id of report.orphanDocuments) orphanVectors += await store.deleteByDocument(id);
  let staleVectors = 0;
  for (const stale of report.staleVectors) {
    staleVectors += await store.deleteByDocument(stale.documentId, {
      keep: { embeddingSpace: stale.keepSpace, chunkIds: stale.keepChunkIds },
    });
  }
  return { orphanVectors, staleVectors };
}
