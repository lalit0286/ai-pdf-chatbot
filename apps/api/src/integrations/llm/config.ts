import { z } from "zod";
import { isOllamaCloudModel } from "../embeddings/catalog";
import { isLoopback, type ConfigIssue } from "../embeddings/config";

/** What the catalog knows about a chat model, checked against `ollama show` and its model card. */
export interface ChatModelSpec {
  /** Longest context the model supports, in tokens. */
  maxContextLength: number;
  /**
   * The `think` value to send. true: the model always reasons first, and
   * Ollama returns the reasoning apart from the answer (qwen3:4b: with
   * `think: false` it reasons anyway, inside the answer). false: reasoning
   * can be turned off. Undefined: the model's default.
   */
  think: boolean | undefined;
  /** Default LLM_MAX_OUTPUT_TOKENS: reasoning counts towards it. */
  maxOutputTokens: number;
  /** Sampling settings from the model card, sent as Ollama options. */
  sampling: Readonly<Record<string, number>>;
  docs: string;
}

export const OLLAMA_CHAT_MODELS: Record<string, ChatModelSpec> = {
  "qwen3:4b": {
    // `ollama show qwen3:4b` (Ollama 0.40.26, Q4_K_M, 2.5 GB), 2026-12-28.
    maxContextLength: 262_144,
    // Measured: with think:false it still reasons, at the start of the
    // answer ("Hmm, the user is asking..."); with think:true the reasoning
    // arrives apart, 400-500 tokens of it on a two-passage question.
    think: true,
    maxOutputTokens: 2048,
    // The model's own defaults, as `ollama show` lists them.
    sampling: { temperature: 0.6, top_k: 20, top_p: 0.95 },
    docs: "https://ollama.com/library/qwen3",
  },
};

export const DEFAULT_LLM_MODEL = "qwen3:4b";
export const DEFAULT_LLM_BASE_URL = "http://localhost:11434";
export const DEFAULT_LLM_CONTEXT = 8192;
export const DEFAULT_MAX_OUTPUT_TOKENS = 1024;
/** Unknown models: the most context allowed without a catalog entry. */
const UNKNOWN_MODEL_MAX_CONTEXT = 131_072;
/** Room for the prompt beyond the answer, at the least. */
const MIN_PROMPT_ROOM = 1024;

export const LLM_PROVIDERS = ["ollama", "fake", "none"] as const;
export type LLMProviderName = Exclude<(typeof LLM_PROVIDERS)[number], "none">;

const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === "" ? undefined : value), schema.optional());

/** The answer model's variables (Phase 9). See the README's "Answers". */
export const llmEnvShape = {
  /** "ollama" (default: this computer), "none" (answers off), "fake" (tests only). */
  LLM_PROVIDER: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.enum(LLM_PROVIDERS).default("ollama"),
  ),
  LLM_MODEL: optional(z.string().trim().min(1)),
  LLM_BASE_URL: optional(
    z.url({ protocol: /^https?$/, error: "must be an http:// or https:// URL" }),
  ),
  /** num_ctx: prompt and answer together, in tokens. */
  LLM_CONTEXT_LENGTH: optional(z.coerce.number().int().min(2048).max(262_144)),
  /** Most tokens an answer may have. */
  LLM_MAX_OUTPUT_TOKENS: optional(z.coerce.number().int().min(64).max(8192)),
  /** Overrides the model card's temperature. */
  LLM_TEMPERATURE: optional(z.coerce.number().min(0).max(2)),
  /** Fail when Ollama sends nothing for this long (loading the model included). */
  LLM_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(1_800_000).default(180_000),
  /** Answers per signed-in user per window. Each one runs the model. */
  ANSWER_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
  ANSWER_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
};

/** The answer model's variables alone, parsed: for tests and tools. */
export const llmEnvSchema = z.object(llmEnvShape);
export type LLMEnv = z.infer<typeof llmEnvSchema>;

export interface LLMConfig {
  provider: LLMProviderName;
  model: string;
  /** No trailing slash. */
  baseUrl: string;
  contextLength: number;
  maxOutputTokens: number;
  sampling: Readonly<Record<string, number>>;
  /** Sent as `think`; undefined: not sent. */
  think: boolean | undefined;
  idleTimeoutMs: number;
  /** Whether the catalog knows the model. */
  knownModel: boolean;
}

/**
 * Checks the answer model's variables together and fills in the model's
 * defaults. Returns every problem at once. Text never leaves this computer:
 * the address must be local, and Ollama's cloud models are refused.
 */
export function resolveLLMConfig(env: LLMEnv & { NODE_ENV: string }): {
  config: LLMConfig | undefined;
  issues: ConfigIssue[];
} {
  const issues: ConfigIssue[] = [];
  const issue = (path: string, message: string) => issues.push({ path, message });
  const provider = env.LLM_PROVIDER;

  if (provider === "none") {
    const stray = (["LLM_MODEL", "LLM_BASE_URL", "LLM_CONTEXT_LENGTH"] as const).filter(
      (name) => env[name] !== undefined,
    );
    if (stray.length > 0) issue("LLM_PROVIDER", `is "none", but ${stray.join(", ")} is set`);
    return { config: undefined, issues };
  }
  if (provider === "fake" && env.NODE_ENV !== "test") {
    issue("LLM_PROVIDER", '"fake" is for automated tests only; use "ollama"');
  }

  const model = env.LLM_MODEL ?? DEFAULT_LLM_MODEL;
  const baseUrl = (env.LLM_BASE_URL ?? DEFAULT_LLM_BASE_URL).replace(/\/+$/, "");
  const base = new URL(baseUrl);
  if (provider === "ollama") {
    if (!isLoopback(base)) {
      issue("LLM_BASE_URL", "must be this computer (localhost): questions and passages stay local");
    }
    if (base.pathname !== "/" && base.pathname !== "") {
      issue(
        "LLM_BASE_URL",
        "must be the Ollama server itself, e.g. http://localhost:11434 (no /v1)",
      );
    }
    if (isOllamaCloudModel(model)) {
      issue(
        "LLM_MODEL",
        "is an Ollama cloud model, which sends the text away: choose a local model",
      );
    }
  }

  const spec = provider === "ollama" ? OLLAMA_CHAT_MODELS[model] : undefined;
  const maxContext = spec?.maxContextLength ?? UNKNOWN_MODEL_MAX_CONTEXT;
  const contextLength = env.LLM_CONTEXT_LENGTH ?? Math.min(DEFAULT_LLM_CONTEXT, maxContext);
  const maxOutputTokens =
    env.LLM_MAX_OUTPUT_TOKENS ?? spec?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  if (contextLength > maxContext) {
    issue("LLM_CONTEXT_LENGTH", `is larger than ${model} supports (${maxContext})`);
  }
  if (contextLength - maxOutputTokens < MIN_PROMPT_ROOM) {
    issue(
      "LLM_MAX_OUTPUT_TOKENS",
      `leaves less than ${MIN_PROMPT_ROOM} tokens of LLM_CONTEXT_LENGTH for the question and passages`,
    );
  }

  const sampling = {
    ...spec?.sampling,
    ...(env.LLM_TEMPERATURE !== undefined && { temperature: env.LLM_TEMPERATURE }),
  };
  return {
    config: {
      provider,
      model: provider === "fake" ? "fake-llm" : model,
      baseUrl,
      contextLength,
      maxOutputTokens,
      sampling,
      think: spec?.think,
      idleTimeoutMs: env.LLM_IDLE_TIMEOUT_MS,
      knownModel: provider === "fake" || spec !== undefined,
    },
    issues,
  };
}
