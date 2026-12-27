import { deleteExpiredRefreshTokens, type DatabaseClient } from "@pdf-chat/database";
import type { Logger } from "pino";

export interface TokenCleanupOptions {
  db: DatabaseClient;
  logger: Logger;
  /** Default: hourly. */
  intervalMs?: number;
}

/**
 * Deletes expired refresh tokens shortly after startup and then on an
 * interval, inside the API process. Every instance runs it; the DELETE is
 * idempotent, so overlap is harmless. A dedicated scheduled job can replace
 * this at deployment time (Phase 12). Returns a function that stops it.
 */
export function startTokenCleanup({
  db,
  logger,
  intervalMs = 60 * 60_000,
}: TokenCleanupOptions): () => void {
  let running = false;

  async function run(): Promise<void> {
    if (running) return;
    running = true;
    try {
      const deleted = await deleteExpiredRefreshTokens(db, new Date());
      if (deleted > 0) logger.info({ deleted }, "expired refresh tokens deleted");
    } catch (error) {
      // The database may be briefly down; the next run tries again.
      logger.warn({ err: error }, "refresh token cleanup failed");
    } finally {
      running = false;
    }
  }

  // unref: the timers never keep the process alive during shutdown.
  const first = setTimeout(() => void run(), 5_000).unref();
  const interval = setInterval(() => void run(), intervalMs).unref();
  return () => {
    clearTimeout(first);
    clearInterval(interval);
  };
}
