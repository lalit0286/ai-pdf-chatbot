import type { Logger } from "pino";
import { describeError } from "../processing/safe-error";
import type { JobQueue } from "./job-queue";

/**
 * Starts the queue, retrying every `retryMs` until it works, so the API can
 * come up before the database does (like the rest of the API, which reports
 * "not ready" until then). Returns a function that stops retrying.
 */
export function startQueueInBackground(
  queue: Pick<JobQueue, "start">,
  logger: Logger,
  retryMs = 5000,
): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const attempt = async () => {
    try {
      await queue.start();
      logger.info("job queue ready");
    } catch (error) {
      if (stopped) return;
      logger.warn({ error: describeError(error) }, "job queue unavailable, retrying");
      timer = setTimeout(() => void attempt(), retryMs);
    }
  };
  void attempt();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
