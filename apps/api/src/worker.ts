// The background worker: a separate process from the HTTP server, so a slow
// or hostile PDF never competes with requests, and each can be scaled and
// restarted on its own. Started by `pnpm dev` and `pnpm start` next to the API.
import { characters } from "@pdf-chat/ai-core";
import { createDatabaseClient } from "@pdf-chat/database";
import { loadEnv, type Env } from "./config/env";
import { createLogger } from "./config/logger";
import { setUpEmbeddingProvider } from "./integrations/embeddings/startup";
import { openVectorStore } from "./integrations/vector-store/startup";
import { PdfjsExtractor } from "./extraction/pdfjs-extractor";
import { PgBossJobQueue } from "./jobs/pg-boss-queue";
import { startQueueWithRetry } from "./jobs/start-queue";
import { createDocumentEmbedder } from "./processing/document-embedder";
import { createDocumentProcessor } from "./processing/document-processor";
import { startRecoverySweep } from "./processing/recovery-sweep";
import { describeError } from "./processing/safe-error";
import { createVectorCleanup, startOrphanSweep } from "./processing/vector-cleanup";
import { createFileStorage } from "./storage/create-file-storage";

const SWEEP_INTERVAL_MS = 2 * 60_000;
const ORPHAN_SWEEP_INTERVAL_MS = 30 * 60_000;
/**
 * Documents embedded at the same time. One: free tiers allow few requests a
 * minute, and the embedding client already sends a document's batches as
 * fast as the limits allow.
 */
const EMBEDDING_CONCURRENCY = 1;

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
const provider = setUpEmbeddingProvider(env, logger);
// Opened even without a provider: deleting a document still removes its vectors.
const store = await openVectorStore(env, logger).catch((error: unknown) => {
  logger.fatal({ error: describeError(error) }, "vector store unavailable");
  process.exit(1);
});
const queue = new PgBossJobQueue({ connectionString: env.DATABASE_URL, logger, role: "worker" });

// Signals are handled from the start: a shutdown while waiting for the
// database must end the wait, not be ignored until it comes up.
const startup = new AbortController();
let stopSweep: (() => void) | undefined;
let stopOrphanSweep: (() => void) | undefined;
let started = false;
let shuttingDown = false;

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "worker shutting down");
  startup.abort();
  stopSweep?.();
  stopOrphanSweep?.();
  try {
    // Stops fetching new jobs and waits for running ones. Jobs still running
    // at the timeout are aborted: their extraction is killed and the job is
    // retried later, by another worker or after a restart.
    if (started) await queue.stop({ graceful: true, timeoutMs: env.SHUTDOWN_TIMEOUT_MS });
  } catch (error) {
    logger.error({ error: describeError(error) }, "job queue failed to stop");
    process.exitCode = 1;
  } finally {
    await store.close().catch((error: unknown) => {
      logger.error({ error: describeError(error) }, "vector store failed to close");
      process.exitCode = 1;
    });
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
    queue,
  });
  await queue.workProcessing(processDocument, { concurrency: env.WORKER_CONCURRENCY });
  if (provider) {
    // Without a provider, embedding jobs wait in the queue (and the sweep
    // queues EXTRACTED documents once one is configured).
    const embed = createDocumentEmbedder({ db, store, provider, logger });
    await queue.workEmbedding(embed, { concurrency: EMBEDDING_CONCURRENCY });
  }
  await queue.workVectorCleanup(createVectorCleanup({ store, logger }), { concurrency: 2 });
  stopSweep = startRecoverySweep({
    db,
    queue,
    logger,
    intervalMs: SWEEP_INTERVAL_MS,
    embed: provider !== undefined,
    // Documents embedded with another model are re-embedded automatically.
    embeddingSpace: provider?.spaceId,
  });
  stopOrphanSweep = startOrphanSweep({ db, store, logger, intervalMs: ORPHAN_SWEEP_INTERVAL_MS });
  logger.info(
    {
      concurrency: env.WORKER_CONCURRENCY,
      chunkSize: env.CHUNK_SIZE,
      chunkOverlap: env.CHUNK_OVERLAP,
      embedding: provider ? provider.spaceId : "off",
      vectorStore: store.kind,
    },
    "worker started",
  );
}
