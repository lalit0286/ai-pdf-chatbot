import type { TransactionClient } from "@pdf-chat/database";

/** The work a job asks for: every job is about one document. */
export interface DocumentJob {
  documentId: string;
}

/** What a handler knows about the attempt it is running. */
export interface JobAttempt {
  /** 0 on the first run, 1 on the first retry, and so on. */
  retryCount: number;
  /** Retries allowed after the first run. */
  retryLimit: number;
  /** Aborted when the job expires or the worker shuts down. */
  signal: AbortSignal;
}

export const isLastAttempt = (attempt: JobAttempt) => attempt.retryCount >= attempt.retryLimit;

/**
 * Throw this from a handler for a temporary fault (database, disk). The job
 * is retried with backoff. Any other completion, including a permanent
 * failure the handler has recorded itself, ends the job.
 */
export type DocumentJobHandler = (job: DocumentJob, attempt: JobAttempt) => Promise<void>;

/**
 * The background queue, independent of the library behind it. Document code
 * depends only on this.
 */
export interface JobQueue {
  start(): Promise<void>;
  /** With `graceful`, running jobs get up to `timeoutMs` to finish. */
  stop(options?: { graceful?: boolean; timeoutMs?: number }): Promise<void>;
  /**
   * Queues processing of a document. With `tx`, the job is written in that
   * transaction: it exists if and only if the transaction commits. Returns
   * false when a job for the document is already queued or running (one at a
   * time per document), which makes repeated calls harmless.
   */
  enqueueProcessing(documentId: string, tx?: TransactionClient): Promise<boolean>;
  /** Queues embedding of an EXTRACTED document's chunks (Phase 7). Same rules. */
  enqueueEmbedding(documentId: string, tx?: TransactionClient): Promise<boolean>;
  /**
   * Queues removal of a deleted document's vectors (Phase 7). Written in the
   * delete's transaction, so the document disappears for the user at once
   * and the vectors follow even if the vector store is down right now.
   */
  enqueueVectorCleanup(documentId: string, tx?: TransactionClient): Promise<boolean>;
  /** Worker processes only: runs `handler` for each job, `concurrency` at a time. */
  workProcessing(handler: DocumentJobHandler, options: { concurrency: number }): Promise<void>;
  workEmbedding(handler: DocumentJobHandler, options: { concurrency: number }): Promise<void>;
  workVectorCleanup(handler: DocumentJobHandler, options: { concurrency: number }): Promise<void>;
}

/** What the API needs from the queue: it only enqueues. */
export type JobEnqueuer = Pick<
  JobQueue,
  "enqueueProcessing" | "enqueueEmbedding" | "enqueueVectorCleanup"
>;

/** Enqueue was called before the queue could start (the database was down at startup). */
export class QueueNotReadyError extends Error {
  constructor() {
    super("The job queue has not started yet");
    this.name = "QueueNotReadyError";
  }
}
