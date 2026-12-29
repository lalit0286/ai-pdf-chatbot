import { estimateTokens } from "@pdf-chat/ai-core";
import { z } from "zod";
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_OLLAMA_CONTEXT,
  DEFAULT_OLLAMA_MODEL,
  DEFAULT_OPENAI_MODEL,
  FAKE_DEFAULT_DIMENSIONS,
  FAKE_MODEL,
  GEMINI_BASE_URL,
  GEMINI_MODELS,
  HOSTED_CLIENT_DEFAULTS,
  INPUT_FORMATS,
  isOllamaCloudModel,
  OLLAMA_BASE_URL,
  OLLAMA_CLIENT_DEFAULTS,
  OLLAMA_MODELS,
  OPENAI_BASE_URL,
  OPENAI_COMPATIBLE_MODELS,
  UNKNOWN_MODEL_LIMITS,
  type InputFormat,
  type ModelSpec,
} from "./catalog";
import { inputTokenBudget, safetyMargin, type EmbeddingClientSettings } from "./embedding-client";

/** An empty value (`EMBEDDING_MODEL=`) means "not set". */
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === "" ? undefined : value), schema.optional());

export const EMBEDDING_PROVIDERS = [
  "ollama",
  "gemini",
  "openai-compatible",
  "fake",
  "none",
] as const;

/**
 * The embedding variables, shared by the API's full configuration and the
 * learning tools (which need only these). The default provider is Ollama on
 * this computer with qwen3-embedding:0.6b: no key, nothing leaves the
 * machine. "none" turns embedding off (documents stop at Text extracted).
 */
export const embeddingEnvShape = {
  EMBEDDING_PROVIDER: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.enum(EMBEDDING_PROVIDERS).default("ollama"),
  ),
  EMBEDDING_MODEL: optional(z.string().trim().min(1)),
  EMBEDDING_DIMENSIONS: optional(z.coerce.number().int().min(1).max(8192)),
  EMBEDDING_BASE_URL: optional(
    z.url({ protocol: /^https?$/, error: "must be an http:// or https:// URL" }),
  ),
  EMBEDDING_API_KEY: optional(z.string().trim().min(1)),
  EMBEDDING_MAX_INPUT_TOKENS: optional(z.coerce.number().int().min(16).max(1_000_000)),
  /** Ollama only: the context (num_ctx) requested per call, in tokens. */
  EMBEDDING_CONTEXT_LENGTH: optional(z.coerce.number().int().min(512).max(131_072)),
  EMBEDDING_BATCH_SIZE: optional(z.coerce.number().int().min(1).max(2048)),
  /** Defaults: 1 for Ollama, 2 for hosted providers. */
  EMBEDDING_CONCURRENCY: optional(z.coerce.number().int().min(1).max(16)),
  /** Defaults: 180 s for Ollama (the first call loads the model), 30 s for hosted providers. */
  EMBEDDING_TIMEOUT_MS: optional(z.coerce.number().int().min(1000).max(600_000)),
  EMBEDDING_MAX_RETRIES: z.coerce.number().int().min(0).max(10).default(4),
};

export const embeddingEnvSchema = z.object(embeddingEnvShape);
export type EmbeddingEnv = z.infer<typeof embeddingEnvSchema>;

export type EmbeddingProviderName = "ollama" | "gemini" | "openai-compatible" | "fake";

/** Everything needed to build a provider, resolved from the environment and the catalog. */
export interface EmbeddingConfig {
  provider: EmbeddingProviderName;
  model: string;
  dimensions: number;
  /** No trailing slash. */
  baseUrl: string;
  apiKey: string | undefined;
  /** Send `dimensions` in OpenAI-compatible and Ollama requests. */
  sendDimensions: boolean;
  /** Ollama: the context length (num_ctx) to request. Undefined for others. */
  contextLength: number | undefined;
  maxInputTokens: number;
  maxBatchSize: number;
  maxBatchTokens: number;
  inputFormat: InputFormat;
  /** Whether the catalog knows the model (else: no prefixes, limits from the environment). */
  knownModel: boolean;
  /**
   * The catalog's measured minimum score for retrieval, when there is one
   * and the vectors are full length: shortened vectors score differently.
   */
  minRelevantScore: number | undefined;
  client: EmbeddingClientSettings;
}

export interface ConfigIssue {
  path: string;
  message: string;
}

/** localhost, 127.0.0.1, [::1] or *.localhost: this computer. */
export const isLoopback = (url: URL) =>
  ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.hostname.endsWith(".localhost");

/**
 * Checks the embedding variables together and fills in the model's
 * defaults. Returns every problem at once; messages never contain values.
 */
export function resolveEmbeddingConfig(env: EmbeddingEnv & { NODE_ENV: string }): {
  config: EmbeddingConfig | undefined;
  issues: ConfigIssue[];
} {
  const issues: ConfigIssue[] = [];
  const issue = (path: string, message: string) => issues.push({ path, message });
  const provider = env.EMBEDDING_PROVIDER;

  if (provider === "none") {
    const stray = (
      [
        "EMBEDDING_MODEL",
        "EMBEDDING_DIMENSIONS",
        "EMBEDDING_BASE_URL",
        "EMBEDDING_API_KEY",
      ] as const
    ).filter((name) => env[name] !== undefined);
    if (stray.length > 0) {
      issue("EMBEDDING_PROVIDER", `is "none", but ${stray.join(", ")} is set: choose a provider`);
    }
    return { config: undefined, issues };
  }

  if (provider === "fake" && env.NODE_ENV !== "test") {
    issue(
      "EMBEDDING_PROVIDER",
      '"fake" is for automated tests only (NODE_ENV=test): it has no understanding of meaning. ' +
        'Use "ollama" (the default)',
    );
    return { config: undefined, issues };
  }

  const defaultBase =
    provider === "gemini"
      ? GEMINI_BASE_URL
      : provider === "fake"
        ? "http://fake.invalid"
        : provider === "ollama"
          ? OLLAMA_BASE_URL
          : OPENAI_BASE_URL;
  const baseUrl = (env.EMBEDDING_BASE_URL ?? defaultBase).replace(/\/+$/, "");
  const base = new URL(baseUrl);
  const isOpenAI = provider === "openai-compatible" && base.hostname === "api.openai.com";
  const apiKey = env.EMBEDDING_API_KEY;

  if ((provider === "gemini" || isOpenAI) && apiKey === undefined) {
    issue("EMBEDDING_API_KEY", `is required for ${isOpenAI ? "OpenAI" : "Gemini"}`);
  }
  if (provider === "ollama") {
    // Everything stays on this computer: a local server, its own API, no
    // key, no cloud models.
    if (!isLoopback(base)) {
      issue(
        "EMBEDDING_BASE_URL",
        "must be Ollama on this computer (http://localhost:11434): text must not leave it",
      );
    }
    if (/\/v1$/.test(base.pathname)) {
      issue(
        "EMBEDDING_BASE_URL",
        "is Ollama's OpenAI-compatible address; give the server itself, e.g. http://localhost:11434 (this app uses /api/embed)",
      );
    }
    if (apiKey !== undefined) {
      issue("EMBEDDING_API_KEY", "is not used by Ollama on this computer; remove it");
    }
  }
  if (apiKey !== undefined && base.protocol === "http:" && !isLoopback(base)) {
    issue("EMBEDDING_BASE_URL", "must use https:// when an API key is sent to another machine");
  }

  let model: string;
  let spec: ModelSpec | undefined;
  if (provider === "fake") {
    model = FAKE_MODEL;
  } else if (provider === "ollama") {
    model = env.EMBEDDING_MODEL ?? DEFAULT_OLLAMA_MODEL;
    if (isOllamaCloudModel(model)) {
      issue(
        "EMBEDDING_MODEL",
        "is an Ollama cloud model, which runs on ollama.com: use a local model such as qwen3-embedding:0.6b",
      );
      return { config: undefined, issues };
    }
    spec = OLLAMA_MODELS[model];
  } else if (provider === "gemini") {
    model = env.EMBEDDING_MODEL ?? DEFAULT_GEMINI_MODEL;
    spec = GEMINI_MODELS[model];
    if (!spec) {
      issue(
        "EMBEDDING_MODEL",
        `is not a supported Gemini embedding model; use one of ${Object.keys(GEMINI_MODELS).join(", ")}`,
      );
      return { config: undefined, issues };
    }
  } else {
    if (env.EMBEDDING_MODEL === undefined && !isOpenAI) {
      issue(
        "EMBEDDING_MODEL",
        "is required for an OpenAI-compatible server other than OpenAI (for Ollama, e.g. embeddinggemma)",
      );
      return { config: undefined, issues };
    }
    model = env.EMBEDDING_MODEL ?? DEFAULT_OPENAI_MODEL;
    spec = OPENAI_COMPATIBLE_MODELS[model];
  }

  // Dimensions.
  let dimensions: number;
  let sendDimensions = false;
  if (provider === "fake") {
    dimensions = env.EMBEDDING_DIMENSIONS ?? FAKE_DEFAULT_DIMENSIONS;
  } else if (spec) {
    dimensions = env.EMBEDDING_DIMENSIONS ?? spec.defaultDimensions;
    const range = spec.dimensionRange;
    if (range && (dimensions < range.min || dimensions > range.max)) {
      issue("EMBEDDING_DIMENSIONS", `must be from ${range.min} to ${range.max} for ${model}`);
    } else if (!range && dimensions !== spec.nativeDimensions) {
      issue(
        "EMBEDDING_DIMENSIONS",
        `must be ${spec.nativeDimensions} for ${model}, which cannot shorten its vectors`,
      );
    }
    sendDimensions = range !== undefined && dimensions !== spec.nativeDimensions;
  } else {
    dimensions = env.EMBEDDING_DIMENSIONS ?? 0;
    if (env.EMBEDDING_DIMENSIONS === undefined) {
      issue("EMBEDDING_DIMENSIONS", `is required for ${model}, which this app does not know`);
    }
  }

  // Ollama: the context requested per call (num_ctx), at most the model's own.
  let contextLength: number | undefined;
  if (provider === "ollama") {
    const modelMax = spec?.maxInputTokens;
    contextLength =
      env.EMBEDDING_CONTEXT_LENGTH ??
      (modelMax === undefined ? undefined : Math.min(DEFAULT_OLLAMA_CONTEXT, modelMax));
    if (contextLength === undefined) {
      issue(
        "EMBEDDING_CONTEXT_LENGTH",
        `is required for ${model}, which this app does not know (see the model's context length)`,
      );
    } else if (modelMax !== undefined && contextLength > modelMax) {
      issue("EMBEDDING_CONTEXT_LENGTH", `must be at most ${modelMax} for ${model}`);
    }
  } else if (env.EMBEDDING_CONTEXT_LENGTH !== undefined) {
    issue("EMBEDDING_CONTEXT_LENGTH", "is only used with EMBEDDING_PROVIDER=ollama");
  }

  // Input limit: the catalog's (for Ollama, the requested context), which
  // the environment may only lower.
  const knownLimit = provider === "fake" ? 8192 : (contextLength ?? spec?.maxInputTokens);
  let maxInputTokens = env.EMBEDDING_MAX_INPUT_TOKENS ?? knownLimit ?? 0;
  if (knownLimit === undefined && env.EMBEDDING_MAX_INPUT_TOKENS === undefined) {
    issue(
      "EMBEDDING_MAX_INPUT_TOKENS",
      `is required for ${model}, which this app does not know (see the model's context length)`,
    );
  } else if (knownLimit !== undefined && maxInputTokens > knownLimit) {
    issue("EMBEDDING_MAX_INPUT_TOKENS", `can only lower ${model}'s limit of ${knownLimit} tokens`);
    maxInputTokens = knownLimit;
  }

  const maxBatchSize =
    provider === "fake" ? 100 : (spec?.maxBatchSize ?? UNKNOWN_MODEL_LIMITS.maxBatchSize);
  // Ollama: one call never carries more tokens than one context holds.
  const maxBatchTokens =
    provider === "fake"
      ? 100_000
      : provider === "ollama" && contextLength !== undefined
        ? contextLength
        : (spec?.maxBatchTokens ?? UNKNOWN_MODEL_LIMITS.maxBatchTokens);
  const defaults = provider === "ollama" ? OLLAMA_CLIENT_DEFAULTS : HOSTED_CLIENT_DEFAULTS;
  const batchSize = env.EMBEDDING_BATCH_SIZE ?? Math.min(defaults.batchSize, maxBatchSize);
  if (batchSize > maxBatchSize) {
    issue("EMBEDDING_BATCH_SIZE", `must be at most ${maxBatchSize} for ${model}`);
  }

  if (issues.length > 0) return { config: undefined, issues };
  return {
    config: {
      provider,
      model,
      dimensions,
      baseUrl,
      apiKey,
      sendDimensions,
      contextLength,
      maxInputTokens,
      maxBatchSize,
      maxBatchTokens,
      inputFormat: spec?.inputFormat ?? INPUT_FORMATS.none,
      knownModel: provider === "fake" || spec !== undefined,
      minRelevantScore:
        spec?.minRelevantScore !== undefined && dimensions === spec.nativeDimensions
          ? spec.minRelevantScore
          : undefined,
      client: {
        batchSize,
        concurrency: env.EMBEDDING_CONCURRENCY ?? defaults.concurrency,
        timeoutMs: env.EMBEDDING_TIMEOUT_MS ?? defaults.timeoutMs,
        maxRetries: env.EMBEDDING_MAX_RETRIES,
      },
    },
    issues,
  };
}

/**
 * Providers told to refuse over-long input instead of truncating it: Gemini
 * (autoTruncate: false) and Ollama (truncate: false). An OpenAI-compatible
 * server may cut it silently, so only our own estimate guards it.
 */
export const rejectsOverlongInput = (config: EmbeddingConfig) =>
  config.provider === "gemini" || config.provider === "ollama" || config.provider === "fake";

/**
 * A warning when CHUNK_SIZE (in characters) may not fit the model. The
 * estimate counts one token per character for non-Latin scripts, so a chunk
 * of CHUNK_SIZE Hindi characters is about CHUNK_SIZE tokens, plus the
 * document prefix. English needs about a quarter of that.
 */
export function chunkSizeWarning(config: EmbeddingConfig, chunkSize: number): string | undefined {
  const overhead = estimateTokens(config.inputFormat.format("", "document"));
  const budget = inputTokenBudget(config.maxInputTokens, rejectsOverlongInput(config));
  const worst = chunkSize + overhead;
  if (worst <= budget) return undefined;
  return (
    `CHUNK_SIZE=${chunkSize} characters may not fit ${config.model}: a chunk of non-Latin text ` +
    `(Hindi, Chinese, …) can be about ${worst} tokens (estimated), over the ${budget}-token limit ` +
    `(${config.maxInputTokens} less the safety margin), and would fail to embed. ` +
    `Set CHUNK_SIZE to ${budget - overhead} or less.`
  );
}

/**
 * Ollama: CHUNK_SIZE must fit the requested context, or chunks would fail to
 * embed. A configuration error, with the context length that would fit.
 */
export function chunkSizeIssue(
  config: EmbeddingConfig | undefined,
  chunkSize: number,
): ConfigIssue | undefined {
  if (config?.provider !== "ollama" || !chunkSizeWarning(config, chunkSize)) return undefined;
  const overhead = estimateTokens(config.inputFormat.format("", "document"));
  const needed = Math.ceil((chunkSize + overhead) / (1 - safetyMargin(true)) / 1024) * 1024;
  return {
    path: "EMBEDDING_CONTEXT_LENGTH",
    message:
      `${config.contextLength ?? config.maxInputTokens} tokens is too small for CHUNK_SIZE=${chunkSize}: ` +
      `a chunk can be about ${chunkSize + overhead} tokens. Set EMBEDDING_CONTEXT_LENGTH to ${needed} or more, ` +
      "or lower CHUNK_SIZE",
  };
}

/**
 * For the command-line tools: reads only the embedding variables (no
 * database or JWT secret needed) and requires a provider.
 */
export function loadEmbeddingConfig(source: Record<string, string | undefined>): EmbeddingConfig {
  const schema = embeddingEnvSchema
    .extend({
      NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    })
    .superRefine((env, ctx) => {
      if (env.EMBEDDING_PROVIDER === "none") {
        ctx.addIssue({
          code: "custom",
          path: ["EMBEDDING_PROVIDER"],
          message: 'is "none": these tools need a provider. Remove it to use Ollama (the default)',
        });
        return;
      }
      for (const { path, message } of resolveEmbeddingConfig(env).issues) {
        ctx.addIssue({ code: "custom", path: [path], message });
      }
    });
  const result = schema.safeParse(source);
  if (!result.success) {
    const problems = result.error.issues.map(
      (issue) => `  - ${issue.path.join(".")}: ${issue.message}`,
    );
    throw new Error(`Invalid embedding configuration:\n${problems.join("\n")}`);
  }
  const { config } = resolveEmbeddingConfig(result.data);
  if (!config) throw new Error("Invalid embedding configuration");
  return config;
}
