import { setTimeout as sleep } from "node:timers/promises";
import type { Logger } from "pino";
import { describeError } from "../processing/safe-error";
import type { JobQueue } from "./job-queue";

export interface StartRetryOptions {
  /** Wait after the first failure; doubles after each one. */
  initialDelayMs?: number;
  /** The longest wait between attempts. */
  maxDelayMs?: number;
  /** Aborting stops retrying (shutdown while the database is still down). */
  signal?: AbortSignal;
}

/**
 * Starts the queue, trying again until the database answers: waits of 1 s,
 * 2 s, 4 s, ... up to 30 s. A database that is down, or not set up yet, at
 * startup is then just a delay instead of a crashed process. Resolves true
 * once started, or false if `signal` aborted first.
 */
export async function startQueueWithRetry(
  queue: Pick<JobQueue, "start">,
  logger: Logger,
  { initialDelayMs = 1000, maxDelayMs = 30_000, signal }: StartRetryOptions = {},
): Promise<boolean> {
  for (let attempt = 1, delayMs = initialDelayMs; ; attempt++) {
    if (signal?.aborted) return false;
    try {
      await queue.start();
      if (attempt > 1) logger.info({ attempts: attempt }, "job queue ready after retrying");
      return true;
    } catch (error) {
      if (signal?.aborted) return false;
      logger.warn(
        { error: describeError(error), attempt, retryInMs: delayMs },
        "job queue unavailable (is the database running and migrated?), retrying",
      );
      try {
        await sleep(delayMs, undefined, { signal });
      } catch {
        return false; // aborted while waiting
      }
      delayMs = Math.min(delayMs * 2, maxDelayMs);
    }
  }
}

/**
 * The API's version: starts the queue in the background, so the API serves
 * requests (answering 503 where it needs the database) while it waits.
 * Returns a function that stops retrying.
 */
export function startQueueInBackground(
  queue: Pick<JobQueue, "start">,
  logger: Logger,
  options: Omit<StartRetryOptions, "signal"> = {},
): () => void {
  const controller = new AbortController();
  void startQueueWithRetry(queue, logger, { ...options, signal: controller.signal }).then(
    (started) => started && logger.info("job queue ready"),
  );
  return () => controller.abort();
}
