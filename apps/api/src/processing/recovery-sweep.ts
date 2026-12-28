import {
  findDocumentsInOtherSpace,
  findDocumentsToEmbed,
  findUnfinishedDocuments,
  queueForEmbedding,
  type DatabaseClient,
} from "@pdf-chat/database";
import type { Logger } from "pino";
import type { JobQueue } from "../jobs/job-queue";
import { describeError } from "./safe-error";

export interface RecoverySweepOptions {
  /** PENDING for longer than this: queue it (again). */
  pendingForMs: number;
  /** PROCESSING for longer than this: queue it (again). */
  processingForMs: number;
  /** EMBEDDING with no progress for longer than this: queue it (again). */
  embeddingForMs: number;
  /** Documents per sweep. */
  batchSize: number;
}

export const RECOVERY_SWEEP: RecoverySweepOptions = {
  pendingForMs: 60_000,
  // Longer than a normal run; a crashed run's own job is retried by the
  // queue's heartbeat check well before this.
  processingForMs: 30 * 60_000,
  // Longer than the longest retry wait of the embedding queue.
  embeddingForMs: 45 * 60_000,
  batchSize: 500,
};

/**
 * The safety net behind the queue. Queues every document that should be
 * moving but may have no job:
 * - uploaded before background processing existed (Phase 4);
 * - left PENDING by a retry whose enqueue was dropped because the previous
 *   job was still finishing;
 * - left PROCESSING after its job ran out of retries while the worker kept
 *   dying (MAX_PROCESSING_ATTEMPTS then ends it as FAILED);
 * and, with `embed` (a worker that has an embedding provider):
 * - EXTRACTED with no job: extracted before Phase 7, or while no provider
 *   was configured;
 * - EMBEDDING with no progress for a while: its worker died, or a slow free
 *   tier used up one job's retries while still making progress;
 * - READY in another embedding space than the worker's (`embeddingSpace`):
 *   the model, its dimensions or its instruction changed. They are sent back
 *   to EXTRACTED and embedded again, never searched with the wrong model.
 *
 * Safe to run at any time, from any number of workers: the queue holds at
 * most one live job per document and drops the rest. Returns the number of
 * jobs actually added.
 */
export async function sweepUnfinishedDocuments(
  db: DatabaseClient,
  queue: JobQueue,
  options: RecoverySweepOptions = RECOVERY_SWEEP,
  now = new Date(),
  { embed = false, embeddingSpace }: { embed?: boolean; embeddingSpace?: string } = {},
): Promise<number> {
  const ids = await findUnfinishedDocuments(db, {
    olderThan: new Date(now.getTime() - options.pendingForMs),
    processingFor: new Date(now.getTime() - options.processingForMs),
    limit: options.batchSize,
  });
  let queued = 0;
  for (const id of ids) {
    if (await queue.enqueueProcessing(id)) queued += 1;
  }
  if (!embed) return queued;
  const toEmbed = await findDocumentsToEmbed(db, {
    olderThan: new Date(now.getTime() - options.pendingForMs),
    embeddingFor: new Date(now.getTime() - options.embeddingForMs),
    limit: options.batchSize,
  });
  for (const id of toEmbed) {
    if (await queue.enqueueEmbedding(id)) queued += 1;
  }
  if (embeddingSpace === undefined) return queued;
  for (const id of await findDocumentsInOtherSpace(db, embeddingSpace, options.batchSize)) {
    const result = await queueForEmbedding(db, id, async (tx) => {
      await queue.enqueueEmbedding(id, tx);
    });
    if (result === "queued") queued += 1;
  }
  return queued;
}

/** Sweeps now and then every `intervalMs`. Returns a function that stops it. */
export function startRecoverySweep({
  db,
  queue,
  logger,
  intervalMs,
  embed = false,
  embeddingSpace,
}: {
  db: DatabaseClient;
  queue: JobQueue;
  logger: Logger;
  intervalMs: number;
  /** Also queue documents waiting for embedding (the worker has a provider). */
  embed?: boolean;
  /** The worker's embedding space: READY documents in another one are reindexed. */
  embeddingSpace?: string | undefined;
}): () => void {
  let running = false;
  const sweep = async () => {
    if (running) return;
    running = true;
    try {
      const queued = await sweepUnfinishedDocuments(db, queue, RECOVERY_SWEEP, new Date(), {
        embed,
        ...(embeddingSpace !== undefined && { embeddingSpace }),
      });
      if (queued > 0) logger.info({ queued }, "recovery sweep queued documents");
    } catch (error) {
      logger.warn({ error: describeError(error) }, "recovery sweep failed");
    } finally {
      running = false;
    }
  };
  void sweep();
  const timer = setInterval(() => void sweep(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
