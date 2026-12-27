import type { Logger } from "pino";
import { embeddingConfigFromEnv, type Env } from "../../config/env";
import { chunkSizeWarning } from "./config";

/**
 * Startup report for the API and the worker. Phase 6 builds no provider in
 * either process (there is nowhere to store vectors until Phase 7), but a
 * configured one is checked now: its variables at load, and here whether
 * CHUNK_SIZE can fit the model.
 */
export function reportEmbeddingSetup(env: Env, logger: Logger): void {
  const config = embeddingConfigFromEnv(env);
  if (!config) {
    logger.info("no embedding provider configured (EMBEDDING_PROVIDER); not needed until Phase 7");
    return;
  }
  logger.info(
    {
      provider: config.provider,
      model: config.model,
      dimensions: config.dimensions,
      endpoint: new URL(config.baseUrl).host,
    },
    "embedding provider configured",
  );
  const warning = chunkSizeWarning(config, env.CHUNK_SIZE);
  if (warning) logger.warn({ chunkSize: env.CHUNK_SIZE, model: config.model }, warning);
}
