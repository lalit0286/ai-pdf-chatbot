import { findUnfinishedDocuments, type DatabaseClient } from "@pdf-chat/database";
import type { Logger } from "pino";
import type { JobQueue } from "../jobs/job-queue";
import { describeError } from "./safe-error";

export interface RecoverySweepOptions {
  /** PENDING for longer than this: queue it (again). */
  pendingForMs: number;
  /** PROCESSING for longer than this: queue it (again). */
  processingForMs: number;
  /** Documents per sweep. */
  batchSize: number;
}

export const RECOVERY_SWEEP: RecoverySweepOptions = {
  pendingForMs: 60_000,
  // Longer than a normal run; a crashed run's own job is retried by the
  // queue's heartbeat check well before this.
  processingForMs: 30 * 60_000,
  batchSize: 500,
};

/**
 * The safety net behind the queue. Queues every document that should be
 * moving but may have no job:
 * - uploaded before background processing existed (Phase 4);
 * - left PENDING by a retry whose enqueue was dropped because the previous
 *   job was still finishing;
 * - left PROCESSING after its job ran out of retries while the worker kept
 *   dying (MAX_PROCESSING_ATTEMPTS then ends it as FAILED).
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
  return queued;
}

/** Sweeps now and then every `intervalMs`. Returns a function that stops it. */
export function startRecoverySweep({
  db,
  queue,
  logger,
  intervalMs,
}: {
  db: DatabaseClient;
  queue: JobQueue;
  logger: Logger;
  intervalMs: number;
}): () => void {
  let running = false;
  const sweep = async () => {
    if (running) return;
    running = true;
    try {
      const queued = await sweepUnfinishedDocuments(db, queue);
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
