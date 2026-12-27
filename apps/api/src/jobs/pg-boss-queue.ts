import type { TransactionClient } from "@pdf-chat/database";
import { fromPrisma, PgBoss, type Queue, type WorkOptions } from "pg-boss";
import type { Logger } from "pino";
import {
  QueueNotReadyError,
  type JobQueue,
  type ProcessDocumentHandler,
  type ProcessDocumentJob,
} from "./job-queue";

export const PROCESS_DOCUMENT_QUEUE = "process-document";

/**
 * Retry policy for temporary faults: up to 4 retries, waiting about 15 s,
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
 * - exclusive: at most one job per singletonKey (the document ID) is queued
 *   or active, so two runs for one document never overlap, and a second
 *   enqueue (a double-clicked retry, a recovery sweep) is simply dropped.
 * - heartbeatSeconds: a running job's worker refreshes its heartbeat
 *   regularly; if the worker dies, the supervisor (in a worker process,
 *   checking each queue once a minute) fails the job 30 to 90 s after the
 *   last beat and it is retried, instead of waiting for the 15-minute expiry.
 * - expireInSeconds: the outer bound on one run, well above the extraction
 *   time limit.
 */
const QUEUE_OPTIONS = {
  policy: "exclusive",
  ...RETRY_POLICY,
  heartbeatSeconds: 30,
  expireInSeconds: 15 * 60,
  deleteAfterSeconds: 7 * 24 * 60 * 60,
} as const satisfies Omit<Queue, "name">;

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
  private readonly queueOptions: Omit<Queue, "name">;

  constructor({ connectionString, logger, role, timings }: PgBossQueueOptions) {
    this.logger = logger;
    this.queueOptions = {
      ...QUEUE_OPTIONS,
      ...(timings && {
        heartbeatSeconds: timings.heartbeatSeconds,
        retryDelay: timings.retryDelay,
      }),
    };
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
    // createQueue does nothing if the queue exists; updateQueue then applies
    // the current settings, so changing them here reaches existing installs.
    // (Only the policy cannot change after creation.)
    await this.boss.createQueue(PROCESS_DOCUMENT_QUEUE, this.queueOptions);
    const { policy: _policy, ...updatable } = this.queueOptions;
    await this.boss.updateQueue(PROCESS_DOCUMENT_QUEUE, updatable);
    this.started = true;
  }

  async stop({ graceful = true, timeoutMs = 10_000 } = {}): Promise<void> {
    this.started = false;
    await this.boss.stop({ graceful, timeout: timeoutMs, close: true });
  }

  async enqueueProcessing(documentId: string, tx?: TransactionClient): Promise<boolean> {
    if (!this.started) throw new QueueNotReadyError();
    const data: ProcessDocumentJob = { documentId };
    const id = await this.boss.send(PROCESS_DOCUMENT_QUEUE, data, {
      singletonKey: documentId,
      // pg-boss's Prisma adapter runs the INSERT through the caller's
      // transaction, so the job commits or rolls back with the document.
      ...(tx && { db: fromPrisma(tx) }),
    });
    return id !== null;
  }

  async workProcessing(
    handler: ProcessDocumentHandler,
    { concurrency }: { concurrency: number },
  ): Promise<void> {
    const options = {
      batchSize: 1,
      localConcurrency: concurrency,
      includeMetadata: true,
    } as const satisfies WorkOptions;
    await this.boss.work<ProcessDocumentJob, void, typeof options>(
      PROCESS_DOCUMENT_QUEUE,
      options,
      async ([job]) => {
        if (!job) return;
        await handler(job.data, {
          retryCount: job.retryCount,
          retryLimit: job.retryLimit,
          signal: job.signal,
        });
      },
    );
  }
}
