import { DEFAULT_TOP_K, type RetrievalSettings } from "@pdf-chat/ai-core";
import { SEARCH_TOP_K_MAX } from "@pdf-chat/shared";
import type { Logger } from "pino";
import { z } from "zod";
import type { EmbeddingConfig } from "../../integrations/embeddings/config";

/** "" counts as not set, as in .env files where a line is left blank. */
const blankAsUnset = (value: unknown) => (value === "" ? undefined : value);

export const DEFAULT_MAX_CONTEXT_TOKENS = 3000;

/** Retrieval settings (Phase 8). All optional; see the README's "Retrieval". */
export const retrievalEnvShape = {
  /** Chunks fetched per question, before neighbours are joined. */
  RETRIEVAL_TOP_K: z.coerce.number().int().min(1).max(SEARCH_TOP_K_MAX).default(DEFAULT_TOP_K),
  /**
   * Matches scoring below this are dropped. Unset: the model's measured
   * value from the catalog, if it has one; otherwise no minimum.
   */
  RETRIEVAL_MIN_SCORE: z.preprocess(blankAsUnset, z.coerce.number().min(-1).max(1).optional()),
  /** Most tokens of passage text returned per question. */
  RETRIEVAL_MAX_CONTEXT_TOKENS: z.coerce
    .number()
    .int()
    .min(100)
    .max(100_000)
    .default(DEFAULT_MAX_CONTEXT_TOKENS),
  /** Searches per signed-in user per window. Each one embeds the question. */
  SEARCH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(30),
  SEARCH_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
};

/** The retrieval variables alone, parsed: for tests and tools. */
export const retrievalEnvSchema = z.object(retrievalEnvShape);
export type RetrievalEnv = z.infer<typeof retrievalEnvSchema>;

/** Where the minimum score came from, for the startup log. */
export type MinScoreSource = "environment" | "measured" | "none";

export interface ResolvedRetrievalSettings extends RetrievalSettings {
  minScoreSource: MinScoreSource;
}

/**
 * The settings retrieval runs with. RETRIEVAL_MIN_SCORE wins; otherwise the
 * catalog's value measured for this model; otherwise none, and every one of
 * the top K matches is returned however weak (the startup log says so).
 */
export function resolveRetrievalSettings(
  env: RetrievalEnv,
  embedding: Pick<EmbeddingConfig, "minRelevantScore"> | undefined,
): ResolvedRetrievalSettings {
  const measured = embedding?.minRelevantScore;
  const [minScore, minScoreSource]: [number | undefined, MinScoreSource] =
    env.RETRIEVAL_MIN_SCORE !== undefined
      ? [env.RETRIEVAL_MIN_SCORE, "environment"]
      : measured !== undefined
        ? [measured, "measured"]
        : [undefined, "none"];
  return {
    topK: env.RETRIEVAL_TOP_K,
    minScore,
    minScoreSource,
    maxContextTokens: env.RETRIEVAL_MAX_CONTEXT_TOKENS,
  };
}

/** Logs the settings searches will use, and warns when there is no minimum score. */
export function reportRetrievalSettings(
  env: RetrievalEnv,
  embedding: EmbeddingConfig | undefined,
  logger: Logger,
): void {
  if (!embedding) return;
  const settings = resolveRetrievalSettings(env, embedding);
  logger.info(
    {
      topK: settings.topK,
      minScore: settings.minScore ?? null,
      minScoreSource: settings.minScoreSource,
      maxContextTokens: settings.maxContextTokens,
    },
    "retrieval settings",
  );
  if (settings.minScoreSource === "none") {
    logger.warn(
      { model: embedding.model, dimensions: embedding.dimensions },
      "no minimum score is known for this embedding model and size: every search returns its top matches however unrelated. Measure one with `pnpm retrieval:calibrate` and set RETRIEVAL_MIN_SCORE",
    );
  }
}
