import type { EmbeddingProvider, LLMProvider, VectorStore } from "@pdf-chat/ai-core";
import type { DatabaseClient } from "@pdf-chat/database";
import cors from "cors";
import express, { type Express } from "express";
import helmet from "helmet";
import type { Logger } from "pino";
import { embeddingConfigFromEnv, llmConfigFromEnv, type Env } from "./config/env";
import type { JobEnqueuer } from "./jobs/job-queue";
import type { FileStorage } from "./storage/file-storage";
import { errorHandler, notFoundHandler } from "./middleware/error-handler";
import { generalRateLimit } from "./middleware/rate-limit";
import { requestLogger } from "./middleware/request-logger";
import { createAccessTokens } from "./modules/auth/access-tokens";
import { answerRouter } from "./modules/answer/answer.routes";
import { createAnswerService, DEFAULT_ESTIMATE_MARGIN } from "./modules/answer/answer.service";
import { authRouter } from "./modules/auth/auth.routes";
import { createAuthService } from "./modules/auth/auth.service";
import { createRefreshCookie } from "./modules/auth/refresh-tokens";
import { documentsRouter } from "./modules/documents/documents.routes";
import { createDocumentsService } from "./modules/documents/documents.service";
import { healthRouter } from "./modules/health/health.routes";
import { resolveRetrievalSettings } from "./modules/search/search-config";
import { searchRouter } from "./modules/search/search.routes";
import { createSearchService } from "./modules/search/search.service";

export interface AppDependencies {
  env: Env;
  logger: Logger;
  db: DatabaseClient;
  storage: FileStorage;
  /** The API only enqueues; the worker process runs the jobs. */
  queue: JobEnqueuer;
  /** The configured embedding space, if any: see DocumentsServiceDependencies. */
  embeddingSpace?: string | undefined;
  /**
   * What POST /api/search needs: the provider embeds questions, the store
   * is searched. Without it (or without a provider), searches answer 503.
   */
  retrieval?: { provider: EmbeddingProvider | undefined; store: VectorStore } | undefined;
  /** The answer model for POST /api/answer. Without it, answering answers 503. */
  llm?: LLMProvider | undefined;
}

/**
 * Builds the Express app without opening a port, so tests can drive it directly.
 * Dependencies are passed in rather than imported, so tests can replace them.
 */
export function createApp({
  env,
  logger,
  db,
  storage,
  queue,
  embeddingSpace,
  retrieval,
  llm,
}: AppDependencies): Express {
  const app = express();
  app.set("trust proxy", env.TRUST_PROXY_HOPS);

  // Order matters: the logger comes first so every later failure has a request ID.
  app.use(requestLogger(logger));
  app.use(helmet());
  app.use(
    cors({
      origin: env.CORS_ORIGINS,
      credentials: true,
      exposedHeaders: [
        "X-Request-Id",
        "RateLimit",
        "Retry-After",
        "Location",
        "Content-Disposition",
        "Content-Length",
        "Content-Range",
        "Accept-Ranges",
      ],
    }),
  );

  // Before the rate limiter, so monitoring can never be throttled.
  app.use("/api/health", healthRouter({ db, readyTimeoutMs: env.DATABASE_READY_TIMEOUT_MS }));

  app.use(generalRateLimit(env));
  app.use(express.json({ limit: "100kb" }));

  const accessTokens = createAccessTokens(env);
  const auth = createAuthService({ db, env, logger, accessTokens });
  app.use(
    "/api/auth",
    authRouter({ env, auth, accessTokens, refreshCookie: createRefreshCookie(env) }),
  );

  // Feature routers mount here, each behind requireAuth (conversations and chat later).
  app.use(
    "/api/documents",
    documentsRouter({
      env,
      documents: createDocumentsService({ db, storage, env, queue, embeddingSpace }),
      storage,
      accessTokens,
    }),
  );

  const retrievalSettings = resolveRetrievalSettings(env, embeddingConfigFromEnv(env));
  const search = createSearchService({
    db,
    provider: retrieval?.provider,
    store: retrieval?.store,
    settings: retrievalSettings,
    logger,
  });
  app.use("/api/search", searchRouter({ env, accessTokens, search }));
  app.use(
    "/api/answer",
    answerRouter({
      env,
      accessTokens,
      logger,
      model: llm?.info.model,
      answers: createAnswerService({
        search,
        llm,
        settings: {
          maxOutputTokens: llmConfigFromEnv(env)?.maxOutputTokens ?? 1024,
          topK: retrievalSettings.topK,
          estimateMargin: DEFAULT_ESTIMATE_MARGIN,
        },
      }),
    }),
  );

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
