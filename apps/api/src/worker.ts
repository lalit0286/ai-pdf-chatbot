// The background worker: a separate process from the HTTP server, so a slow
// or hostile PDF never competes with requests, and each can be scaled and
// restarted on its own. Started by `pnpm dev` and `pnpm start` next to the API.
import { characters } from "@pdf-chat/ai-core";
import { createDatabaseClient } from "@pdf-chat/database";
import { loadEnv, type Env } from "./config/env";
import { createLogger } from "./config/logger";
import { reportEmbeddingSetup } from "./integrations/embeddings/startup";
import { PdfjsExtractor } from "./extraction/pdfjs-extractor";
import { PgBossJobQueue } from "./jobs/pg-boss-queue";
import { startQueueWithRetry } from "./jobs/start-queue";
import { createDocumentProcessor } from "./processing/document-processor";
import { startRecoverySweep } from "./processing/recovery-sweep";
import { describeError } from "./processing/safe-error";
import { createFileStorage } from "./storage/create-file-storage";

const SWEEP_INTERVAL_MS = 2 * 60_000;

function loadEnvOrExit(): Env {
  try {
    return loadEnv(process.env);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}

const env = loadEnvOrExit();
const logger = createLogger(env).child({ process: "worker" });
const db = createDatabaseClient(env.DATABASE_URL);
const storage = await createFileStorage(env).catch((error: unknown) => {
  logger.fatal(
    { error: describeError(error), dir: env.STORAGE_LOCAL_DIR },
    "file storage unavailable",
  );
  process.exit(1);
});
reportEmbeddingSetup(env, logger);
const queue = new PgBossJobQueue({ connectionString: env.DATABASE_URL, logger, role: "worker" });

// Signals are handled from the start: a shutdown while waiting for the
// database must end the wait, not be ignored until it comes up.
const startup = new AbortController();
let stopSweep: (() => void) | undefined;
let started = false;
let shuttingDown = false;

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "worker shutting down");
  startup.abort();
  stopSweep?.();
  try {
    // Stops fetching new jobs and waits for running ones. Jobs still running
    // at the timeout are aborted: their extraction is killed and the job is
    // retried later, by another worker or after a restart.
    if (started) await queue.stop({ graceful: true, timeoutMs: env.SHUTDOWN_TIMEOUT_MS });
  } catch (error) {
    logger.error({ error: describeError(error) }, "job queue failed to stop");
    process.exitCode = 1;
  } finally {
    await db.$disconnect().catch((error: unknown) => {
      logger.error({ error: describeError(error) }, "database disconnect failed");
      process.exitCode = 1;
    });
    logger.info("worker stopped");
  }
}

process.on("SIGTERM", (signal) => void shutdown(signal));
process.on("SIGINT", (signal) => void shutdown(signal));

// A database that is down (or not set up yet) at startup is waited for, not
// fatal: under `pnpm dev` a crashed worker would stay down until a file
// changed, and documents would sit at "Queued".
const queueStarted = await startQueueWithRetry(queue, logger, { signal: startup.signal });
if (queueStarted && shuttingDown) {
  // The shutdown came while the last attempt was succeeding: undo it.
  await queue.stop({ graceful: false });
} else if (queueStarted) {
  started = true;
  const processDocument = createDocumentProcessor({
    db,
    storage,
    extractor: new PdfjsExtractor({ memoryLimitMb: env.PDF_WORKER_MEMORY_MB }),
    logger,
    limits: {
      maxPages: env.PDF_MAX_PAGES,
      timeoutMs: env.PDF_EXTRACTION_TIMEOUT_MS,
      maxTextChars: env.PDF_MAX_TEXT_CHARS,
    },
    chunking: { size: env.CHUNK_SIZE, overlap: env.CHUNK_OVERLAP, length: characters },
  });
  await queue.workProcessing(processDocument, { concurrency: env.WORKER_CONCURRENCY });
  stopSweep = startRecoverySweep({ db, queue, logger, intervalMs: SWEEP_INTERVAL_MS });
  logger.info(
    {
      concurrency: env.WORKER_CONCURRENCY,
      chunkSize: env.CHUNK_SIZE,
      chunkOverlap: env.CHUNK_OVERLAP,
    },
    "worker started",
  );
}
