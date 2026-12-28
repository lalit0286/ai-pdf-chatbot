import type { VectorStore } from "@pdf-chat/ai-core";
import { existingDocumentIds, type DatabaseClient } from "@pdf-chat/database";
import type { Logger } from "pino";
import { isLastAttempt, type DocumentJobHandler } from "../jobs/job-queue";
import { describeError } from "./safe-error";

/**
 * The job queued by a delete: removes the document's vectors. The document
 * is already gone for the user; if the vector store is down, this throws and
 * the queue retries for hours. After that, the orphan sweep (or
 * `pnpm vectors:check --apply`) still finds the vectors.
 */
export function createVectorCleanup({
  store,
  logger,
}: {
  store: VectorStore;
  logger: Logger;
}): DocumentJobHandler {
  return async ({ documentId }, attempt) => {
    const log = logger.child({ documentId, retry: attempt.retryCount, stage: "vector-cleanup" });
    try {
      const removed = await store.deleteByDocument(documentId, { signal: attempt.signal });
      log.info({ removed }, "vectors of deleted document removed");
    } catch (error) {
      const context = { error: describeError(error) };
      if (isLastAttempt(attempt)) {
        log.error(
          { ...context, recovery: "the orphan sweep, or pnpm vectors:check --apply" },
          "could not remove vectors of deleted document, no retries left",
        );
      } else {
        log.warn(context, "could not remove vectors of deleted document, will retry");
      }
      throw new Error("vector cleanup failed");
    }
  };
}

/**
 * Document IDs that have vectors in the store but no document in PostgreSQL:
 * left by a cleanup that ran out of retries, or a worker that died between
 * storing a batch and noticing the delete.
 */
export async function findOrphanedVectorDocuments(
  db: DatabaseClient,
  store: VectorStore,
): Promise<string[]> {
  const inStore = await store.listDocumentIds();
  const orphans: string[] = [];
  for (let i = 0; i < inStore.length; i += 1000) {
    const batch = inStore.slice(i, i + 1000);
    const existing = await existingDocumentIds(db, batch);
    orphans.push(...batch.filter((id) => !existing.has(id)));
  }
  return orphans;
}

/** Deletes the vectors of orphaned documents. Returns how many vectors went. */
export async function removeOrphanedVectors(
  db: DatabaseClient,
  store: VectorStore,
): Promise<{ documents: number; vectors: number }> {
  const orphans = await findOrphanedVectorDocuments(db, store);
  let vectors = 0;
  for (const id of orphans) vectors += await store.deleteByDocument(id);
  return { documents: orphans.length, vectors };
}

/** Runs the orphan sweep now and then every `intervalMs`. Returns a function that stops it. */
export function startOrphanSweep({
  db,
  store,
  logger,
  intervalMs,
}: {
  db: DatabaseClient;
  store: VectorStore;
  logger: Logger;
  intervalMs: number;
}): () => void {
  let running = false;
  const sweep = async () => {
    if (running) return;
    running = true;
    try {
      const removed = await removeOrphanedVectors(db, store);
      if (removed.documents > 0) logger.info(removed, "orphan sweep removed vectors");
    } catch (error) {
      logger.warn({ error: describeError(error) }, "orphan sweep failed");
    } finally {
      running = false;
    }
  };
  void sweep();
  const timer = setInterval(() => void sweep(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
