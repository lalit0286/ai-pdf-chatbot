import type { EmbeddingProvider } from "@pdf-chat/ai-core";
import type { Logger } from "pino";
import { embeddingConfigFromEnv, type Env } from "../../config/env";
import { chunkSizeWarning } from "./config";
import { createEmbeddingProvider } from "./create-embedding-provider";

/**
 * Builds the configured embedding provider (no network call) and reports
 * the setup, for the API and the worker. Undefined when none is configured:
 * the worker then extracts documents but leaves them at EXTRACTED, and the
 * API cannot tell which READY documents need reindexing.
 */
export function setUpEmbeddingProvider(env: Env, logger: Logger): EmbeddingProvider | undefined {
  const config = embeddingConfigFromEnv(env);
  if (!config) {
    logger.warn(
      "no embedding provider configured (EMBEDDING_PROVIDER): documents stop at 'Text extracted' until one is",
    );
    return undefined;
  }
  const provider = createEmbeddingProvider(config, { logger, nodeEnv: env.NODE_ENV });
  logger.info(
    {
      provider: config.provider,
      model: config.model,
      dimensions: config.dimensions,
      endpoint: new URL(config.baseUrl).host,
      embeddingSpace: provider.spaceId,
    },
    "embedding provider configured",
  );
  const warning = chunkSizeWarning(config, env.CHUNK_SIZE);
  if (warning) logger.warn({ chunkSize: env.CHUNK_SIZE, model: config.model }, warning);
  return provider;
}
