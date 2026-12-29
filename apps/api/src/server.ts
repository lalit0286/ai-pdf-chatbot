import { createServer } from "node:http";
import { createDatabaseClient, isDatabaseReachable } from "@pdf-chat/database";
import { createApp } from "./app";
import { embeddingConfigFromEnv, loadEnv, type Env } from "./config/env";
import { createLogger } from "./config/logger";
import { setUpEmbeddingProvider } from "./integrations/embeddings/startup";
import { setUpLLMProvider } from "./integrations/llm/startup";
import { openVectorStore } from "./integrations/vector-store/startup";
import { PgBossJobQueue } from "./jobs/pg-boss-queue";
import { startQueueInBackground } from "./jobs/start-queue";
import { startTokenCleanup } from "./modules/auth/token-cleanup";
import { reportRetrievalSettings } from "./modules/search/search-config";
import { createFileStorage } from "./storage/create-file-storage";
import { closeServer } from "./utils/close-server";

function loadEnvOrExit(): Env {
  try {
    return loadEnv(process.env);
  } catch (error) {
    // The logger needs a valid config, so write straight to stderr.
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}

const env = loadEnvOrExit();
const logger = createLogger(env);
// Connects lazily: the API starts even if the database is down, and
// /api/health/ready reports 503 until it is reachable.
const db = createDatabaseClient(env.DATABASE_URL);
// Unlike the database, storage must work at startup: an unwritable directory
// is a configuration error, better found now than on the first upload.
const storage = await createFileStorage(env).catch((error: unknown) => {
  logger.fatal({ err: error, dir: env.STORAGE_LOCAL_DIR }, "file storage unavailable");
  process.exit(1);
});
// The API only enqueues jobs (inside the upload transaction); the worker
// process, `src/worker.ts`, runs them.
// The worker embeds documents; the API embeds only questions (POST
// /api/search). READY documents embedded in another space are shown as
// needing reindexing, and not searched.
const provider = setUpEmbeddingProvider(env, logger);
const embeddingSpace = provider?.spaceId;
// The same store the worker writes: SQLite's WAL journal lets this process
// read while the worker writes. A store that cannot open is a configuration
// error, like storage.
const store = await openVectorStore(env, logger).catch((error: unknown) => {
  logger.fatal({ err: error }, "vector store unavailable");
  process.exit(1);
});
reportRetrievalSettings(env, embeddingConfigFromEnv(env), logger);
// The answer model (Phase 9): only the API uses it, for POST /api/answer.
const llm = setUpLLMProvider(env, logger);
const queue = new PgBossJobQueue({ connectionString: env.DATABASE_URL, logger, role: "api" });
const stopQueueStart = startQueueInBackground(queue, logger);
const server = createServer(
  createApp({
    env,
    logger,
    db,
    storage,
    queue,
    embeddingSpace,
    retrieval: { provider, store },
    llm,
  }),
);
const stopTokenCleanup = startTokenCleanup({ db, logger });

server.on("error", (error) => {
  // For example EADDRINUSE. Setting exitCode lets the log line flush first.
  logger.fatal({ err: error }, "server failed");
  process.exitCode = 1;
});

server.listen(env.PORT, () => {
  logger.info({ port: env.PORT, env: env.NODE_ENV }, "api listening");
  // An early, visible warning beats discovering it on the first request.
  void isDatabaseReachable(db, env.DATABASE_READY_TIMEOUT_MS, (error) => {
    logger.warn({ err: error }, "database unreachable at startup");
  }).then((reachable) => {
    if (reachable) logger.info("database reachable");
  });
});

let shuttingDown = false;

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "shutting down");
  stopTokenCleanup();
  try {
    // Open requests finish first, so none loses its database connection mid-query.
    const { drained } = await closeServer(server, env.SHUTDOWN_TIMEOUT_MS);
    logger.info({ drained }, "http server closed");
    stopQueueStart();
    await queue.stop({ graceful: false });
  } catch (error) {
    logger.error({ err: error }, "http server failed to close");
    process.exitCode = 1;
  } finally {
    await store.close().catch((error: unknown) => {
      logger.error({ err: error }, "vector store failed to close");
      process.exitCode = 1;
    });
    // Close the pool even if the server did not close cleanly, or the open
    // connections keep the process alive.
    await db.$disconnect().catch((error: unknown) => {
      logger.error({ err: error }, "database disconnect failed");
      process.exitCode = 1;
    });
    logger.info("shutdown complete");
  }
}

process.on("SIGTERM", (signal) => void shutdown(signal));
process.on("SIGINT", (signal) => void shutdown(signal));
