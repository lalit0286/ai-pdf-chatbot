import {
  EmbeddingError,
  VectorStoreError,
  type EmbeddingProvider,
  type VectorRecord,
  type VectorStore,
} from "@pdf-chat/ai-core";
import {
  claimDocumentForEmbedding,
  finishEmbedding,
  embeddingState,
  listChunksToEmbed,
  markEmbeddingFailed,
  noteEmbeddingProgress,
  type ChunkToEmbed,
  type DatabaseClient,
} from "@pdf-chat/database";
import type { Logger } from "pino";
import { isLastAttempt, type DocumentJobHandler, type JobAttempt } from "../jobs/job-queue";
import { EMBEDDING_FAILURE_MESSAGES, modelNotDownloadedMessage } from "./failure-messages";
import { describeError } from "./safe-error";

/**
 * Runs since the last progress, across every job for the document. Above the
 * queue's 11 attempts per job, so one job's retries always play out; the cap
 * stops a document that crashes the worker every time from looping forever
 * via the recovery sweep.
 */
export const MAX_EMBEDDING_ATTEMPTS = 12;

/** Chunks embedded and stored per step: progress is saved after each. */
export const EMBEDDING_GROUP_SIZE = 64;

export interface DocumentEmbedderDeps {
  db: DatabaseClient;
  store: VectorStore;
  provider: EmbeddingProvider;
  logger: Logger;
  groupSize?: number;
}

interface RunStats {
  chunks: number;
  /** Already stored by an earlier run, in this embedding space. */
  reused: number;
  embedded: number;
  /** Vectors of old chunks or another embedding space, removed. */
  removed: number;
  requests: number;
  estimatedTokens: number;
}

/**
 * One job: a document's chunks -> embeddings -> vector store -> READY.
 *
 * - Resumable: vectors already stored in the current embedding space are
 *   kept, so a retry after a failure halfway only embeds (and pays for) what
 *   is missing. Progress is stored every `groupSize` chunks.
 * - Idempotent: upserts by chunk ID, and vectors that no longer match a
 *   chunk (the document was extracted again) or come from another embedding
 *   space are deleted first. Running twice leaves one correct set.
 * - READY only once every chunk's vector is confirmed in the store, in one
 *   transaction that also checks the chunks have not changed.
 * - A document deleted meanwhile: the run stops at the next step and
 *   deletes what it stored; the delete's own cleanup job does the same.
 *
 * Failures: temporary ones (rate limits, the provider or the vector store
 * down, a database fault, shutdown) throw, and the queue retries with
 * backoff. Permanent ones mark the document FAILED with a readable message
 * and complete the job.
 *
 * Logs carry ids, counts and timings, never chunk text or vectors.
 */
export function createDocumentEmbedder(deps: DocumentEmbedderDeps): DocumentJobHandler {
  const { db, store, provider } = deps;
  const groupSize = deps.groupSize ?? EMBEDDING_GROUP_SIZE;
  const space = provider.spaceId;

  return async ({ documentId }, attempt) => {
    const log = deps.logger.child({ documentId, retry: attempt.retryCount, stage: "embed" });
    const started = Date.now();
    const claimed = await claimDocumentForEmbedding(db, documentId);
    if (!claimed) {
      log.info("nothing to embed: document deleted or not waiting");
      return;
    }
    if (claimed.embeddingAttempts > MAX_EMBEDDING_ATTEMPTS) {
      log.error({ attempts: claimed.embeddingAttempts }, "giving up: too many attempts");
      await markEmbeddingFailed(db, documentId, EMBEDDING_FAILURE_MESSAGES.gaveUp);
      return;
    }

    const stats: RunStats = {
      chunks: 0,
      reused: 0,
      embedded: 0,
      removed: 0,
      requests: 0,
      estimatedTokens: 0,
    };
    try {
      const chunks = await listChunksToEmbed(db, documentId);
      stats.chunks = chunks.length;
      if (chunks.length === 0) {
        log.warn("no chunks to embed");
        await markEmbeddingFailed(db, documentId, EMBEDDING_FAILURE_MESSAGES.noChunks);
        return;
      }
      const chunkIds = chunks.map((chunk) => chunk.id);
      const options = { signal: attempt.signal };

      // Stale vectors first: those of chunks that no longer exist, and any
      // in another embedding space (a reindex after a model change).
      stats.removed = await store.deleteByDocument(documentId, {
        ...options,
        keep: { embeddingSpace: space, chunkIds },
      });
      const stored = new Set(
        (await store.listByDocument(documentId, options)).map((key) => key.chunkId),
      );
      const missing = chunks.filter((chunk) => !stored.has(chunk.id));
      stats.reused = chunks.length - missing.length;

      for (let i = 0; i < missing.length; i += groupSize) {
        // Deleted or taken back meanwhile? Stop before paying for more.
        const state = await embeddingState(db, documentId);
        if (state !== "embedding") {
          if (state === "gone") stats.removed += await store.deleteByDocument(documentId);
          log.info({ ...stats, state }, "embedding stopped: document deleted or changed");
          return;
        }
        const group = missing.slice(i, i + groupSize);
        await embedAndStore(group, claimed.userId, documentId, attempt, stats);
        await noteEmbeddingProgress(db, documentId);
      }

      // Trust, but verify: READY means every chunk has a vector here.
      const present = new Set(
        (await store.listByDocument(documentId, options))
          .filter((key) => key.embeddingSpace === space)
          .map((key) => key.chunkId),
      );
      const absent = chunkIds.filter((id) => !present.has(id)).length;
      if (absent > 0) {
        throw new VectorStoreError(
          "unavailable",
          `${absent} vectors missing after storing them; will retry`,
        );
      }

      const result = await finishEmbedding(db, documentId, { embeddingSpace: space, chunkIds });
      if (result === "gone") {
        // Deleted between the last step and now: remove what this run stored.
        stats.removed += await store.deleteByDocument(documentId);
      }
      log.info(
        { result, ...stats, embeddingSpace: space, ms: Date.now() - started },
        result === "ready" ? "document embedded" : "embedding discarded",
      );
    } catch (error) {
      await handleFailure(error, documentId, attempt, log, stats);
    }
  };

  async function embedAndStore(
    group: readonly ChunkToEmbed[],
    userId: string,
    documentId: string,
    attempt: JobAttempt,
    stats: RunStats,
  ): Promise<void> {
    const result = await provider.embedDocuments(
      group.map((chunk) => chunk.content),
      { signal: attempt.signal },
    );
    stats.requests += result.stats.requests;
    stats.estimatedTokens += result.stats.estimatedTokens;
    const records: VectorRecord[] = group.map((chunk, index) => {
      const vector = result.vectors[index];
      if (!vector) throw new EmbeddingError("invalid_response", "fewer vectors than texts");
      return { chunkId: chunk.id, documentId, userId, embeddingSpace: space, vector };
    });
    await store.upsert(records, { signal: attempt.signal });
    stats.embedded += records.length;
  }

  async function handleFailure(
    error: unknown,
    documentId: string,
    attempt: JobAttempt,
    log: Logger,
    stats: RunStats,
  ): Promise<void> {
    const context = { ...stats, error: describeError(error) };
    const permanent = permanentFailure(error, provider);
    if (permanent) {
      log.warn({ ...context, kind: kindOf(error) }, "embedding failed");
      await markEmbeddingFailed(db, documentId, permanent.message, {
        dropChunks: permanent.dropChunks,
      });
      return;
    }
    if (attempt.signal.aborted) {
      // Shutdown or expiry: stays EMBEDDING and runs again, keeping progress.
      log.info(context, "embedding interrupted");
      throw new Error("embedding interrupted");
    }
    if (isLastAttempt(attempt)) {
      if (stats.embedded > 0) {
        // Still getting somewhere, just slowly (a free tier's limit): leave
        // it EMBEDDING; the recovery sweep queues a new job in a while.
        log.warn(context, "embedding paused: retries used up but progress made");
        throw new Error(`temporary embedding failure: ${kindOf(error)}`);
      }
      log.error(context, "embedding failed, no retries left");
      const unreachableOllama =
        provider.info.provider === "ollama" &&
        error instanceof EmbeddingError &&
        (error.kind === "network" || error.kind === "timeout");
      await markEmbeddingFailed(
        db,
        documentId,
        unreachableOllama
          ? EMBEDDING_FAILURE_MESSAGES.ollamaUnavailable
          : EMBEDDING_FAILURE_MESSAGES.unavailable,
      );
      return;
    }
    log.warn({ ...context, kind: kindOf(error) }, "embedding failed, will retry");
    // The queue stores the thrown error: a summary, never chunk text.
    throw new Error(`temporary embedding failure: ${kindOf(error)}`);
  }
}

function kindOf(error: unknown): string {
  if (error instanceof EmbeddingError) return `embedding/${error.kind}`;
  if (error instanceof VectorStoreError) return `vector-store/${error.kind}`;
  return error instanceof Error ? error.name : "unknown";
}

/** Failures that would happen again on retry: the document is marked FAILED. */
function permanentFailure(
  error: unknown,
  provider: EmbeddingProvider,
): { message: string; dropChunks: boolean } | undefined {
  if (error instanceof EmbeddingError && !error.temporary) {
    switch (error.kind) {
      case "model_not_found":
        return { message: modelNotDownloadedMessage(provider.info.model), dropChunks: false };
      case "quota_exhausted":
        return { message: EMBEDDING_FAILURE_MESSAGES.quota, dropChunks: false };
      case "input_too_long":
        // Chunks made with a CHUNK_SIZE too large for this model: a retry
        // must chunk again, so they go.
        return { message: EMBEDDING_FAILURE_MESSAGES.inputTooLong, dropChunks: true };
      default:
        return { message: EMBEDDING_FAILURE_MESSAGES.configuration, dropChunks: false };
    }
  }
  if (error instanceof VectorStoreError && !error.temporary) {
    // A closed store means shutdown: temporary in effect.
    if (error.kind === "closed") return undefined;
    return { message: EMBEDDING_FAILURE_MESSAGES.configuration, dropChunks: false };
  }
  return undefined;
}
