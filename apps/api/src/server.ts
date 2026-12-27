import { createServer } from "node:http";
import { createApp } from "./app";
import { loadEnv, type Env } from "./config/env";
import { createLogger } from "./config/logger";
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
const server = createServer(createApp({ env, logger }));

server.on("error", (error) => {
  // For example EADDRINUSE. Setting exitCode lets the log line flush first.
  logger.fatal({ err: error }, "server failed");
  process.exitCode = 1;
});

server.listen(env.PORT, () => {
  logger.info({ port: env.PORT, env: env.NODE_ENV }, "api listening");
});

let shuttingDown = false;

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "shutting down");
  try {
    const { drained } = await closeServer(server, env.SHUTDOWN_TIMEOUT_MS);
    // Database pool and job workers will be closed here in later phases.
    logger.info({ drained }, "shutdown complete");
  } catch (error) {
    logger.error({ err: error }, "shutdown failed");
    process.exitCode = 1;
  }
}

process.on("SIGTERM", (signal) => void shutdown(signal));
process.on("SIGINT", (signal) => void shutdown(signal));
