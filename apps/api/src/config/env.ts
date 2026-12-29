import path from "node:path";
import {
  DEFAULT_CHUNKING,
  InvalidChunkingSettingsError,
  validateChunkingSettings,
} from "@pdf-chat/ai-core";
import { z } from "zod";
import {
  chunkSizeIssue,
  embeddingEnvShape,
  resolveEmbeddingConfig,
  type EmbeddingConfig,
} from "../integrations/embeddings/config";
import { vectorStoreEnvShape, vectorStoreIssues } from "../integrations/vector-store/config";
import { llmEnvShape, resolveLLMConfig, type LLMConfig } from "../integrations/llm/config";
import { retrievalEnvShape } from "../modules/search/search-config";

/**
 * RFC 7518 requires HS256 keys of at least 256 bits: 32 bytes. Length cannot
 * prove randomness, so the README says to generate it (`openssl rand -base64 48`
 * gives 384 random bits in 64 characters).
 */
export const JWT_SECRET_MIN_LENGTH = 32;

/** The placeholder in .env.example. Fine for local development, refused in production. */
export const EXAMPLE_JWT_SECRET = "dev-only-insecure-jwt-secret-replace-before-deploying";

/** True for "https://app.example.com", false for wildcards, paths and trailing slashes. */
function isWebOrigin(value: string): boolean {
  return /^https?:/.test(value) && URL.canParse(value) && new URL(value).origin === value;
}

const origin = z.string().refine(isWebOrigin, {
  error: "must be bare origins such as https://app.example.com (no path or trailing slash)",
});

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(0).max(65535).default(4000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  CORS_ORIGINS: z
    .string()
    .default("http://localhost:3000")
    .transform((value) => value.split(",").map((item) => item.trim()))
    .pipe(z.array(origin).min(1)),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
  TRUST_PROXY_HOPS: z.coerce.number().int().nonnegative().default(0),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  // Required, no default: a silent fallback could point the API at the wrong database.
  DATABASE_URL: z.url({
    protocol: /^postgres(ql)?$/,
    error: "must be a postgresql:// connection URL",
  }),
  /** How long GET /api/health/ready waits for the database before answering 503. */
  DATABASE_READY_TIMEOUT_MS: z.coerce.number().int().positive().default(2_000),

  // Authentication. Required, no default: a secret must never fall back silently.
  JWT_SECRET: z.string().min(JWT_SECRET_MIN_LENGTH, {
    error: `must be at least ${JWT_SECRET_MIN_LENGTH} characters; generate one with \`openssl rand -base64 48\``,
  }),
  JWT_ISSUER: z.string().min(1).default("pdf-chat-api"),
  JWT_AUDIENCE: z.string().min(1).default("pdf-chat-web"),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(5).max(3_600).default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(14),
  // Stricter per-IP limits for the auth endpoints, on top of the general one.
  AUTH_RATE_LIMIT_WINDOW_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(15 * 60_000),
  LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
  REGISTER_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(5),
  REFRESH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(60),

  // Uploads and storage.
  STORAGE_DRIVER: z.enum(["local"]).default("local"),
  /**
   * Where the local driver keeps files. Relative paths resolve against the
   * API's working directory (apps/api with the pnpm scripts). Must not be
   * anything a web server serves: a path with a "public" or "static" folder
   * is refused.
   */
  STORAGE_LOCAL_DIR: z
    .string()
    .min(1)
    .default("storage")
    .transform((value) => path.resolve(value))
    .refine((value) => !value.split(path.sep).some((part) => /^(public|static)$/i.test(part)), {
      error: "must not be inside a public or static directory",
    })
    .refine((value) => value !== path.parse(value).root, {
      error: "must not be the file system root",
    }),
  /** Largest accepted PDF, in bytes. Default 25 MiB. */
  UPLOAD_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(1024 ** 3)
    .default(25 * 1024 ** 2),
  /** Total bytes each user may store. Default 500 MiB. */
  USER_STORAGE_QUOTA_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(500 * 1024 ** 2),
  /** Uploads per user per window. */
  UPLOAD_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(60),
  UPLOAD_RATE_LIMIT_WINDOW_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(15 * 60_000),

  // Background processing (the worker process).
  /** Documents processed at the same time by one worker process. */
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  /** Chunk size and overlap, in characters (Unicode code points). */
  CHUNK_SIZE: z.coerce.number().int().default(DEFAULT_CHUNKING.size),
  CHUNK_OVERLAP: z.coerce.number().int().default(DEFAULT_CHUNKING.overlap),
  /** A PDF with more pages is refused without being read. */
  PDF_MAX_PAGES: z.coerce.number().int().min(1).max(10_000).default(500),
  /** Wall-clock limit for extracting one PDF. */
  PDF_EXTRACTION_TIMEOUT_MS: z.coerce.number().int().min(1000).max(1_800_000).default(120_000),
  /** Most text accepted from one PDF, in characters. */
  PDF_MAX_TEXT_CHARS: z.coerce.number().int().min(1000).default(5_000_000),
  /** Heap limit of the separate process that parses one PDF. */
  PDF_WORKER_MEMORY_MB: z.coerce.number().int().min(192).max(8192).default(512),

  // Embeddings (Phase 6). All optional until EMBEDDING_PROVIDER is set; then
  // only what that provider needs is required. See integrations/embeddings/config.ts.
  ...embeddingEnvShape,

  // Vector store (Phase 7). See integrations/vector-store/config.ts.
  ...vectorStoreEnvShape,

  // Retrieval and search (Phase 8). See modules/search/search-config.ts.
  ...retrievalEnvShape,

  // The answer model (Phase 9). See integrations/llm/config.ts.
  ...llmEnvShape,
});

const checkedEnvSchema = envSchema.superRefine((env, ctx) => {
  if (env.NODE_ENV === "production" && env.JWT_SECRET === EXAMPLE_JWT_SECRET) {
    ctx.addIssue({
      code: "custom",
      path: ["JWT_SECRET"],
      message: "is the value from .env.example; generate a real one for production",
    });
  }
  try {
    validateChunkingSettings({ size: env.CHUNK_SIZE, overlap: env.CHUNK_OVERLAP });
  } catch (error) {
    if (!(error instanceof InvalidChunkingSettingsError)) throw error;
    ctx.addIssue({
      code: "custom",
      path: [error.field === "size" ? "CHUNK_SIZE" : "CHUNK_OVERLAP"],
      message: error.message,
    });
  }
  if (env.USER_STORAGE_QUOTA_BYTES < env.UPLOAD_MAX_BYTES) {
    ctx.addIssue({
      code: "custom",
      path: ["USER_STORAGE_QUOTA_BYTES"],
      message: "must be at least UPLOAD_MAX_BYTES",
    });
  }
  const embedding = resolveEmbeddingConfig(env);
  const chunkFit = chunkSizeIssue(embedding.config, env.CHUNK_SIZE);
  for (const { path, message } of [
    ...embedding.issues,
    ...(chunkFit ? [chunkFit] : []),
    ...vectorStoreIssues(env),
    ...resolveLLMConfig(env).issues,
  ]) {
    ctx.addIssue({ code: "custom", path: [path], message });
  }
  if (env.ACCESS_TOKEN_TTL_SECONDS >= env.REFRESH_TOKEN_TTL_DAYS * 86_400) {
    ctx.addIssue({
      code: "custom",
      path: ["ACCESS_TOKEN_TTL_SECONDS"],
      message: "must be shorter than REFRESH_TOKEN_TTL_DAYS",
    });
  }
});

export type Env = z.infer<typeof envSchema>;

/** The embedding provider's settings, or undefined when none is configured (allowed in Phase 6). */
export function embeddingConfigFromEnv(env: Env): EmbeddingConfig | undefined {
  return resolveEmbeddingConfig(env).config;
}

/** The answer model's settings, or undefined when answers are off (LLM_PROVIDER=none). */
export function llmConfigFromEnv(env: Env): LLMConfig | undefined {
  return resolveLLMConfig(env).config;
}

/** Parses configuration once at startup, reporting every problem at the same time. */
export function loadEnv(source: Record<string, string | undefined>): Env {
  const result = checkedEnvSchema.safeParse(source);
  if (!result.success) {
    // Names and reasons only: values could be secrets.
    const problems = result.error.issues.map(
      (issue) => `  - ${issue.path.join(".")}: ${issue.message}`,
    );
    throw new Error(`Invalid environment configuration:\n${problems.join("\n")}`);
  }
  return result.data;
}
