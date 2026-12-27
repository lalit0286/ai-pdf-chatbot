import type { DatabaseClient } from "@pdf-chat/database";
import cors from "cors";
import express, { type Express } from "express";
import helmet from "helmet";
import type { Logger } from "pino";
import type { Env } from "./config/env";
import { errorHandler, notFoundHandler } from "./middleware/error-handler";
import { generalRateLimit } from "./middleware/rate-limit";
import { requestLogger } from "./middleware/request-logger";
import { healthRouter } from "./modules/health/health.routes";

export interface AppDependencies {
  env: Env;
  logger: Logger;
  db: DatabaseClient;
}

/**
 * Builds the Express app without opening a port, so tests can drive it directly.
 * Dependencies are passed in rather than imported, so tests can replace them.
 */
export function createApp({ env, logger, db }: AppDependencies): Express {
  const app = express();
  app.set("trust proxy", env.TRUST_PROXY_HOPS);

  // Order matters: the logger comes first so every later failure has a request ID.
  app.use(requestLogger(logger));
  app.use(helmet());
  app.use(
    cors({
      origin: env.CORS_ORIGINS,
      credentials: true,
      exposedHeaders: ["X-Request-Id", "RateLimit", "Retry-After"],
    }),
  );

  // Before the rate limiter, so monitoring can never be throttled.
  app.use("/api/health", healthRouter({ db, readyTimeoutMs: env.DATABASE_READY_TIMEOUT_MS }));

  app.use(generalRateLimit(env));
  app.use(express.json({ limit: "100kb" }));

  // Feature routers (auth, documents, conversations, ai) mount here.

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
