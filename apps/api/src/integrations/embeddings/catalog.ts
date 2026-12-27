/**
 * The embedding models this app knows, with the limits and input formatting
 * from each one's official documentation (checked 2026-12-27; links below).
 *
 * A model missing from here can still be used through the OpenAI-compatible
 * provider, given EMBEDDING_DIMENSIONS and EMBEDDING_MAX_INPUT_TOKENS: it is
 * then embedded without any prefixes.
 */

export type InputKind = "document" | "query";

/**
 * How texts are prepared before embedding. Some models are trained to embed
 * a search question differently from the passage that answers it, and say
 * how: a prefix in the text, or a task type in the request.
 */
export interface InputFormat {
  /** Part of the embedding space: change it when the formatting changes. */
  id: string;
  /** The text the model sees. */
  format(text: string, kind: InputKind): string;
  /** Gemini's task_type, for models that take one instead of a prefix. */
  taskType?: Record<InputKind, string>;
}

const prefixed = (id: string, prefixes: Record<InputKind, string>): InputFormat => ({
  id,
  format: (text, kind) => `${prefixes[kind]}${text}`,
});

export const INPUT_FORMATS = {
  /** No preparation (OpenAI's models, BGE-M3). */
  none: { id: "none", format: (text) => text },
  /**
   * Gemini Embedding 2 and EmbeddingGemma: "task: search result | query: …"
   * and "title: none | text: …". (gemini-embedding-2 refuses task_type.)
   */
  geminiTaskPrefix: prefixed("gemini-task-prefix-v1", {
    query: "task: search result | query: ",
    document: "title: none | text: ",
  }),
  /** gemini-embedding-001: the text as it is, plus a task type. */
  geminiTaskType: {
    id: "gemini-task-type-v1",
    format: (text) => text,
    taskType: { query: "RETRIEVAL_QUERY", document: "RETRIEVAL_DOCUMENT" },
  },
  /** nomic-embed-text: a required task prefix. */
  nomicSearchPrefix: prefixed("nomic-search-prefix-v1", {
    query: "search_query: ",
    document: "search_document: ",
  }),
  /** Qwen3-Embedding: an instruction for queries only. */
  qwen3Instruct: prefixed("qwen3-instruct-v1", {
    query:
      "Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery:",
    document: "",
  }),
} satisfies Record<string, InputFormat>;

export interface ModelSpec {
  /** The vector length the model produces natively. */
  nativeDimensions: number;
  /** Used when EMBEDDING_DIMENSIONS is not set. */
  defaultDimensions: number;
  /** When the output can be shortened (Matryoshka): the allowed range. */
  dimensionRange?: { min: number; max: number };
  maxInputTokens: number;
  maxBatchSize: number;
  maxBatchTokens: number;
  inputFormat: InputFormat;
  /** Where the numbers above come from. */
  docs: string;
}

/**
 * Gemini. Batch size: the current docs state no per-call maximum for
 * batchEmbedContents; 100 is the limit the API has enforced historically,
 * used here as a conservative cap. Tokens per call: not documented either;
 * 100,000 is our own cap, to keep requests a reasonable size.
 */
export const GEMINI_MODELS: Record<string, ModelSpec> = {
  "gemini-embedding-2": {
    nativeDimensions: 3072,
    // 768 is one of the three recommended sizes (768, 1536, 3072): a quarter
    // of the storage of 3072 for a small loss in quality.
    defaultDimensions: 768,
    dimensionRange: { min: 128, max: 3072 },
    maxInputTokens: 8192,
    maxBatchSize: 100,
    maxBatchTokens: 100_000,
    inputFormat: INPUT_FORMATS.geminiTaskPrefix,
    docs: "https://ai.google.dev/gemini-api/docs/embeddings",
  },
  "gemini-embedding-001": {
    nativeDimensions: 3072,
    defaultDimensions: 768,
    dimensionRange: { min: 128, max: 3072 },
    maxInputTokens: 2048,
    maxBatchSize: 100,
    maxBatchTokens: 100_000,
    inputFormat: INPUT_FORMATS.geminiTaskType,
    docs: "https://ai.google.dev/gemini-api/docs/embeddings",
  },
};

export const DEFAULT_GEMINI_MODEL = "gemini-embedding-2";
export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

/**
 * OpenAI (https://api.openai.com/v1) and models commonly served by Ollama's
 * OpenAI-compatible API. Keyed by the exact model name sent to the server.
 *
 * For Ollama, batch limits are not documented; 256 texts and 100,000 tokens
 * per request are our own caps. Context sizes are those Ollama's library
 * lists, which can be smaller than the model's own maximum.
 */
export const OPENAI_COMPATIBLE_MODELS: Record<string, ModelSpec> = {
  // OpenAI: 1 to 2,048 inputs, at most 8,192 tokens each and 300,000 per request.
  "text-embedding-3-small": {
    nativeDimensions: 1536,
    defaultDimensions: 1536,
    dimensionRange: { min: 1, max: 1536 },
    maxInputTokens: 8192,
    maxBatchSize: 2048,
    maxBatchTokens: 300_000,
    inputFormat: INPUT_FORMATS.none,
    docs: "https://platform.openai.com/docs/guides/embeddings",
  },
  "text-embedding-3-large": {
    nativeDimensions: 3072,
    defaultDimensions: 3072,
    dimensionRange: { min: 1, max: 3072 },
    maxInputTokens: 8192,
    maxBatchSize: 2048,
    maxBatchTokens: 300_000,
    inputFormat: INPUT_FORMATS.none,
    docs: "https://platform.openai.com/docs/guides/embeddings",
  },
  // Ollama. EmbeddingGemma: 768 (or 512, 256, 128), 2K context, 100+ languages.
  ...aliases(["embeddinggemma", "embeddinggemma:latest", "embeddinggemma:300m"], {
    nativeDimensions: 768,
    defaultDimensions: 768,
    dimensionRange: { min: 128, max: 768 },
    maxInputTokens: 2048,
    maxBatchSize: 256,
    maxBatchTokens: 100_000,
    inputFormat: INPUT_FORMATS.geminiTaskPrefix,
    docs: "https://ollama.com/library/embeddinggemma",
  }),
  // nomic-embed-text v1.5: 768, prefixes required, trained mostly on English.
  ...aliases(["nomic-embed-text", "nomic-embed-text:latest", "nomic-embed-text:v1.5"], {
    nativeDimensions: 768,
    defaultDimensions: 768,
    maxInputTokens: 2048,
    maxBatchSize: 256,
    maxBatchTokens: 100_000,
    inputFormat: INPUT_FORMATS.nomicSearchPrefix,
    docs: "https://ollama.com/library/nomic-embed-text",
  }),
  // BGE-M3: 1024, 8K context, 100+ languages, no instructions needed.
  ...aliases(["bge-m3", "bge-m3:latest", "bge-m3:567m"], {
    nativeDimensions: 1024,
    defaultDimensions: 1024,
    maxInputTokens: 8192,
    maxBatchSize: 256,
    maxBatchTokens: 100_000,
    inputFormat: INPUT_FORMATS.none,
    docs: "https://ollama.com/library/bge-m3",
  }),
  // Qwen3-Embedding 0.6B: up to 1024 (32 to 1024), 32K context, 100+ languages.
  "qwen3-embedding:0.6b": {
    nativeDimensions: 1024,
    defaultDimensions: 1024,
    dimensionRange: { min: 32, max: 1024 },
    maxInputTokens: 32_768,
    maxBatchSize: 256,
    maxBatchTokens: 100_000,
    inputFormat: INPUT_FORMATS.qwen3Instruct,
    docs: "https://ollama.com/library/qwen3-embedding",
  },
};

export const DEFAULT_OPENAI_MODEL = "text-embedding-3-small";
export const OPENAI_BASE_URL = "https://api.openai.com/v1";

/** Limits for a model this catalog does not know. */
export const UNKNOWN_MODEL_LIMITS = { maxBatchSize: 64, maxBatchTokens: 50_000 } as const;

/** The fake test provider. */
export const FAKE_MODEL = "fake-lexical-v1";
export const FAKE_DEFAULT_DIMENSIONS = 64;

function aliases(names: string[], spec: ModelSpec): Record<string, ModelSpec> {
  return Object.fromEntries(names.map((name) => [name, spec]));
}
