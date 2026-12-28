import { createHash } from "node:crypto";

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

/**
 * A format that adds a prefix (an instruction) before the text. Its id ends
 * with a fingerprint of the exact prefixes, so editing an instruction gives a
 * new embedding space: vectors made with the old wording are reindexed, never
 * compared with queries made with the new one.
 */
const prefixed = (name: string, prefixes: Record<InputKind, string>): InputFormat => ({
  id: `${name}~${fingerprint(prefixes)}`,
  format: (text, kind) => `${prefixes[kind]}${text}`,
});

function fingerprint(prefixes: Record<InputKind, string>): string {
  const canonical = JSON.stringify({ document: prefixes.document, query: prefixes.query });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 12);
}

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
  /**
   * Qwen3-Embedding: "Instruct: {task_description}\nQuery:{query}" for
   * queries only ("No need to add instruction for retrieval documents"),
   * with the model card's own retrieval task. From
   * https://huggingface.co/Qwen/Qwen3-Embedding-0.6B (checked 2026-12-28).
   */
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
  /**
   * Retrieval's minimum score (cosine similarity) for this model, measured
   * with `pnpm retrieval:calibrate` at nativeDimensions and this inputFormat;
   * see the README's "Choosing the minimum score". Only for models measured
   * here: a value from one model means nothing for another.
   */
  minRelevantScore?: number;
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

/**
 * Ollama's own API (POST /api/embed), on this computer. Keyed by the exact
 * model tag. `maxInputTokens` is the model's own context length; the context
 * actually requested per call is EMBEDDING_CONTEXT_LENGTH (num_ctx), which
 * becomes the input limit.
 */
export const OLLAMA_MODELS: Record<string, ModelSpec> = {
  // Qwen3-Embedding 0.6B: "Embedding Dimension: Up to 1024, supports
  // user-defined output dimensions ranging from 32 to 1024"; "Context
  // Length: 32k" (Hugging Face model card). Ollama: 639MB, 32K context.
  "qwen3-embedding:0.6b": {
    nativeDimensions: 1024,
    defaultDimensions: 1024,
    dimensionRange: { min: 32, max: 1024 },
    maxInputTokens: 32_768,
    maxBatchSize: 32,
    maxBatchTokens: 32_768,
    inputFormat: INPUT_FORMATS.qwen3Instruct,
    // Measured 2026-12-28 (Ollama 0.40.26, Q8_0): right chunks scored 0.365
    // and up, questions unrelated to the documents 0.311 at most.
    minRelevantScore: 0.33,
    docs: "https://huggingface.co/Qwen/Qwen3-Embedding-0.6B",
  },
  ...aliases(["embeddinggemma", "embeddinggemma:latest", "embeddinggemma:300m"], {
    nativeDimensions: 768,
    defaultDimensions: 768,
    dimensionRange: { min: 128, max: 768 },
    maxInputTokens: 2048,
    maxBatchSize: 32,
    maxBatchTokens: 2048,
    inputFormat: INPUT_FORMATS.geminiTaskPrefix,
    docs: "https://ollama.com/library/embeddinggemma",
  }),
  ...aliases(["nomic-embed-text", "nomic-embed-text:latest", "nomic-embed-text:v1.5"], {
    nativeDimensions: 768,
    defaultDimensions: 768,
    maxInputTokens: 2048,
    maxBatchSize: 32,
    maxBatchTokens: 2048,
    inputFormat: INPUT_FORMATS.nomicSearchPrefix,
    docs: "https://ollama.com/library/nomic-embed-text",
  }),
  ...aliases(["bge-m3", "bge-m3:latest", "bge-m3:567m"], {
    nativeDimensions: 1024,
    defaultDimensions: 1024,
    maxInputTokens: 8192,
    maxBatchSize: 32,
    maxBatchTokens: 8192,
    inputFormat: INPUT_FORMATS.none,
    docs: "https://ollama.com/library/bge-m3",
  }),
};

export const DEFAULT_OLLAMA_MODEL = "qwen3-embedding:0.6b";
export const OLLAMA_BASE_URL = "http://localhost:11434";
/** Tokens of context requested per call (num_ctx) unless EMBEDDING_CONTEXT_LENGTH says otherwise. */
export const DEFAULT_OLLAMA_CONTEXT = 8192;
/**
 * Local defaults: one request at a time and small batches (a laptop, not a
 * service), and a long timeout, because the first request also loads the
 * model into memory.
 */
export const OLLAMA_CLIENT_DEFAULTS = { batchSize: 8, concurrency: 1, timeoutMs: 180_000 };
export const HOSTED_CLIENT_DEFAULTS = { batchSize: 100, concurrency: 2, timeoutMs: 30_000 };

/**
 * Ollama "cloud" models run on ollama.com, not here: tags such as
 * `gemma4:cloud` (or a `-cloud` suffix). Refused, so no text leaves this computer.
 */
export const isOllamaCloudModel = (model: string) => /(?:^|[:-])cloud$/i.test(model.trim());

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
