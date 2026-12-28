import type { TransactionClient } from "@pdf-chat/database";
import { fromPrisma, PgBoss, type Queue, type WorkOptions } from "pg-boss";
import type { Logger } from "pino";
import {
  QueueNotReadyError,
  type DocumentJob,
  type DocumentJobHandler,
  type JobQueue,
} from "./job-queue";

export const PROCESS_DOCUMENT_QUEUE = "process-document";
export const EMBED_DOCUMENT_QUEUE = "embed-document";
export const DELETE_VECTORS_QUEUE = "delete-document-vectors";
export const ALL_QUEUES = [PROCESS_DOCUMENT_QUEUE, EMBED_DOCUMENT_QUEUE, DELETE_VECTORS_QUEUE];

/**
 * Extraction: up to 4 retries for temporary faults, waiting about 15 s,
 * 30 s, 60 s, 120 s (exponential, with jitter, capped at 10 minutes).
 * Permanent failures (a corrupt PDF) never reach this: the handler records
 * them and completes the job.
 */
export const RETRY_POLICY = {
  retryLimit: 4,
  retryDelay: 15,
  retryBackoff: true,
  retryDelayMax: 600,
} as const;

/**
 * Embedding: more patience. The embedding client already retries a rate
 * limit a few times within one run; when that is not enough (a free tier's
 * per-minute or per-day limit), the job waits about 30 s, 1, 2, 4, 8, 16
 * minutes, then every 30 minutes, about 2.5 hours in all, before the
 * document is marked FAILED. Each run keeps the vectors it stored, so a
 * retry only embeds what is still missing.
 */
export const EMBEDDING_RETRY_POLICY = {
  retryLimit: 10,
  retryDelay: 30,
  retryBackoff: true,
  retryDelayMax: 30 * 60,
} as const;

/**
 * Vector cleanup after a delete: the document is already gone for the user,
 * so this can keep trying for a long time while the vector
 * store is down (about 14 hours). If even that runs out, the worker's orphan sweep removes
 * the vectors later.
 */
export const CLEANUP_RETRY_POLICY = {
  retryLimit: 20,
  retryDelay: 30,
  retryBackoff: true,
  retryDelayMax: 60 * 60,
} as const;

/**
 * - exclusive: at most one job per singletonKey (the document ID) is queued
 *   or active, so two runs for one document never overlap, and a second
 *   enqueue (a double-clicked retry, a recovery sweep) is simply dropped.
 * - heartbeatSeconds: a running job's worker refreshes its heartbeat
 *   regularly; if the worker dies, the supervisor (in a worker process,
 *   checking each queue once a minute) fails the job 30 to 90 s after the
 *   last beat and it is retried, instead of waiting for the expiry.
 * - expireInSeconds: the outer bound on one run, well above the extraction
 *   time limit, and for embedding, above a large document at a slow free
 *   tier.
 */
const BASE_OPTIONS = {
  policy: "exclusive",
  heartbeatSeconds: 30,
  deleteAfterSeconds: 7 * 24 * 60 * 60,
} as const satisfies Omit<Queue, "name">;

const QUEUES: Record<string, Omit<Queue, "name">> = {
  [PROCESS_DOCUMENT_QUEUE]: { ...BASE_OPTIONS, ...RETRY_POLICY, expireInSeconds: 15 * 60 },
  [EMBED_DOCUMENT_QUEUE]: { ...BASE_OPTIONS, ...EMBEDDING_RETRY_POLICY, expireInSeconds: 60 * 60 },
  [DELETE_VECTORS_QUEUE]: { ...BASE_OPTIONS, ...CLEANUP_RETRY_POLICY, expireInSeconds: 15 * 60 },
};

export interface PgBossQueueOptions {
  connectionString: string;
  logger: Logger;
  /**
   * "worker" also runs pg-boss's maintenance: retrying jobs whose heartbeat
   * stopped, expiring and archiving old ones. The API only enqueues.
   */
  role: "api" | "worker";
  /**
   * Tests only: shorter timings, so recovering a killed worker's job takes
   * seconds instead of the production 30 to 90 s.
   */
  timings?: {
    heartbeatSeconds: number;
    /** How often the supervisor wakes, and how often it checks each queue. */
    superviseIntervalSeconds: number;
    retryDelay: number;
  };
}

/**
 * The queue on PostgreSQL with pg-boss (MIT): jobs live in a `pgboss` schema
 * in the same database, so no Redis is needed, and enqueueing can share a
 * transaction with the document it belongs to.
 */
export class PgBossJobQueue implements JobQueue {
  private readonly boss: PgBoss;
  private readonly logger: Logger;
  private started = false;
  private readonly timings: PgBossQueueOptions["timings"];

  constructor({ connectionString, logger, role, timings }: PgBossQueueOptions) {
    this.logger = logger;
    this.timings = timings;
    this.boss = new PgBoss({
      connectionString,
      // Maintenance and monitoring in the worker only; the API stays light.
      supervise: role === "worker",
      schedule: false,
      ...(timings && {
        superviseIntervalSeconds: timings.superviseIntervalSeconds,
        monitorIntervalSeconds: timings.superviseIntervalSeconds,
      }),
      max: role === "worker" ? 4 : 2,
    });
    // pg-boss reports connection trouble through events; without a listener
    // an "error" event would crash the process.
    this.boss.on("error", (error) => this.logger.error({ err: error }, "job queue error"));
  }

  async start(): Promise<void> {
    // Creates or migrates the pgboss schema the first time (under an advisory
    // lock, so the API and the worker can start together).
    await this.boss.start();
    for (const [name, defaults] of Object.entries(QUEUES)) {
      const options = {
        ...defaults,
        ...(this.timings && {
          heartbeatSeconds: this.timings.heartbeatSeconds,
          retryDelay: this.timings.retryDelay,
        }),
      };
      // createQueue does nothing if the queue exists; updateQueue then
      // applies the current settings, so changing them here reaches existing
      // installs. (Only the policy cannot change after creation.)
      await this.boss.createQueue(name, options);
      const { policy: _policy, ...updatable } = options;
      await this.boss.updateQueue(name, updatable);
    }
    this.started = true;
  }

  async stop({ graceful = true, timeoutMs = 10_000 } = {}): Promise<void> {
    this.started = false;
    await this.boss.stop({ graceful, timeout: timeoutMs, close: true });
  }

  enqueueProcessing(documentId: string, tx?: TransactionClient): Promise<boolean> {
    return this.enqueue(PROCESS_DOCUMENT_QUEUE, documentId, tx);
  }

  enqueueEmbedding(documentId: string, tx?: TransactionClient): Promise<boolean> {
    return this.enqueue(EMBED_DOCUMENT_QUEUE, documentId, tx);
  }

  enqueueVectorCleanup(documentId: string, tx?: TransactionClient): Promise<boolean> {
    return this.enqueue(DELETE_VECTORS_QUEUE, documentId, tx);
  }

  workProcessing(handler: DocumentJobHandler, options: { concurrency: number }): Promise<void> {
    return this.work(PROCESS_DOCUMENT_QUEUE, handler, options);
  }

  workEmbedding(handler: DocumentJobHandler, options: { concurrency: number }): Promise<void> {
    return this.work(EMBED_DOCUMENT_QUEUE, handler, options);
  }

  workVectorCleanup(handler: DocumentJobHandler, options: { concurrency: number }): Promise<void> {
    return this.work(DELETE_VECTORS_QUEUE, handler, options);
  }

  private async enqueue(name: string, documentId: string, tx?: TransactionClient) {
    if (!this.started) throw new QueueNotReadyError();
    const data: DocumentJob = { documentId };
    const id = await this.boss.send(name, data, {
      singletonKey: documentId,
      // pg-boss's Prisma adapter runs the INSERT through the caller's
      // transaction, so the job commits or rolls back with the document.
      ...(tx && { db: fromPrisma(tx) }),
    });
    return id !== null;
  }

  private async work(
    name: string,
    handler: DocumentJobHandler,
    { concurrency }: { concurrency: number },
  ): Promise<void> {
    const options = {
      batchSize: 1,
      localConcurrency: concurrency,
      includeMetadata: true,
    } as const satisfies WorkOptions;
    await this.boss.work<DocumentJob, void, typeof options>(name, options, async ([job]) => {
      if (!job) return;
      await handler(job.data, {
        retryCount: job.retryCount,
        retryLimit: job.retryLimit,
        signal: job.signal,
      });
    });
  }
}
