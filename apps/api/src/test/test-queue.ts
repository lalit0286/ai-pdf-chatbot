import type { DatabaseClient } from "@pdf-chat/database";
import { pino } from "pino";
import type { JobEnqueuer } from "../jobs/job-queue";
import { ALL_QUEUES, PgBossJobQueue, PROCESS_DOCUMENT_QUEUE } from "../jobs/pg-boss-queue";

/**
 * Short timings for recovery tests: a dead worker's job is retried about 11 s
 * after its last heartbeat, instead of 30 to 90 s.
 */
export const FAST_TIMINGS = { heartbeatSeconds: 10, superviseIntervalSeconds: 1, retryDelay: 1 };

/**
 * A started queue on the test database. Call `stop()` when done. Always with
 * the fast timings: starting applies the queue's settings, and every test
 * process must agree on them.
 */
export async function startTestQueue(databaseUrl: string, role: "api" | "worker" = "api") {
  const queue = new PgBossJobQueue({
    connectionString: databaseUrl,
    logger: pino({ level: "silent" }),
    role,
    timings: FAST_TIMINGS,
  });
  await queue.start();
  return queue;
}

export interface QueuedJob {
  state: string;
  documentId: string;
  retryCount: number;
}

/** The jobs of one queue (processing by default), oldest first. */
export async function queuedJobs(
  db: DatabaseClient,
  queue: string = PROCESS_DOCUMENT_QUEUE,
): Promise<QueuedJob[]> {
  return db.$queryRawUnsafe<QueuedJob[]>(
    `SELECT state::text AS state, data->>'documentId' AS "documentId", retry_count AS "retryCount"
       FROM pgboss.job WHERE name = $1 ORDER BY created_on, id`,
    queue,
  );
}

/** Deletes every job of every queue, so each test starts with an empty queue. */
export async function clearJobs(db: DatabaseClient): Promise<void> {
  await db.$executeRawUnsafe(`DELETE FROM pgboss.job WHERE name = ANY($1::text[])`, ALL_QUEUES);
}

const noQueue = () => Promise.reject(new Error("this test app has no job queue"));

/** For apps whose tests never upload: fails loudly if a job is ever queued. */
export const unusedQueue: JobEnqueuer = {
  enqueueProcessing: noQueue,
  enqueueEmbedding: noQueue,
  enqueueVectorCleanup: noQueue,
};
