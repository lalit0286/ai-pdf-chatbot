import type { EmbeddingProvider } from "@pdf-chat/ai-core";
import type { Logger } from "pino";
import { embeddingConfigFromEnv, type Env } from "../../config/env";
import { chunkSizeWarning } from "./config";
import { createEmbeddingProvider } from "./create-embedding-provider";
import { reportOllamaStatus } from "./ollama-status";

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
      "embedding is off (EMBEDDING_PROVIDER=none): documents stop at 'Text extracted' until a provider is set",
    );
    return undefined;
  }
  const provider = createEmbeddingProvider(config, { logger, nodeEnv: env.NODE_ENV });
  logger.info(
    {
      provider: config.provider,
      model: config.model,
      dimensions: config.dimensions,
      ...(config.contextLength !== undefined && { contextLength: config.contextLength }),
      endpoint: new URL(config.baseUrl).host,
      embeddingSpace: provider.spaceId,
    },
    "embedding provider configured",
  );
  if (config.provider === "ollama") {
    // CHUNK_SIZE against the context was checked at load (an error there).
    void reportOllamaStatus(config, logger);
  } else {
    const warning = chunkSizeWarning(config, env.CHUNK_SIZE);
    if (warning) logger.warn({ chunkSize: env.CHUNK_SIZE, model: config.model }, warning);
  }
  return provider;
}
