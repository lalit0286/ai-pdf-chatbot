/**
 * The embedding provider interface. apps/api implements it once per vendor
 * (Gemini, OpenAI-compatible, a test fake); everything else depends only on
 * this.
 */

/** What a provider is, and the limits the client must respect. */
export interface EmbeddingModelInfo {
  /** "gemini", "openai-compatible", "fake". */
  provider: string;
  /** Where the vectors come from, when it matters (the server of an OpenAI-compatible API). */
  endpoint: string;
  model: string;
  /** Length of every vector it returns. */
  dimensions: number;
  /** Longest input the model accepts, in its tokens. */
  maxInputTokens: number;
  /** Most texts in one request. */
  maxBatchSize: number;
  /** Most tokens across all texts of one request. */
  maxBatchTokens: number;
  /**
   * How texts are prepared before embedding, e.g. "task: search result |
   * query: …" for queries. A change here changes the vectors, so it is part
   * of the embedding space.
   */
  inputFormat: string;
  /**
   * "estimate" when input lengths are measured with a local approximation
   * rather than the model's own tokenizer.
   */
  tokenCounting: "estimate" | "exact";
}

/** Token usage, when the provider reports it. */
export interface EmbeddingUsage {
  inputTokens: number;
}

/** What one call did, for logs and the learning tools. */
export interface EmbeddingCallStats {
  /** HTTP requests made, retries included. */
  requests: number;
  retries: number;
  /** Our own estimate of the input tokens, prefixes included. */
  estimatedTokens: number;
}

export interface DocumentEmbeddings {
  /** One unit-length vector per input text, in input order. */
  vectors: number[][];
  /** Undefined if the provider did not report usage for every request. */
  usage: EmbeddingUsage | undefined;
  stats: EmbeddingCallStats;
}

export interface QueryEmbedding {
  vector: number[];
  usage: EmbeddingUsage | undefined;
  stats: EmbeddingCallStats;
}

/**
 * The part of the standard AbortSignal this package needs. ai-core has no
 * DOM or Node types; the platform's AbortSignal fits this shape.
 */
export interface CancellationSignal {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: "abort", listener: () => void): void;
}

export interface EmbedOptions {
  /** Aborting stops waiting, cancels requests in flight and starts no new ones. */
  signal?: CancellationSignal;
}

export interface EmbeddingProvider {
  readonly info: EmbeddingModelInfo;
  /** See embeddingSpaceId: vectors are comparable only within one space. */
  readonly spaceId: string;
  /**
   * Embeds texts to be searched (chunks). Splits them into as many requests
   * as the limits need. Throws EmbeddingError.
   */
  embedDocuments(texts: readonly string[], options?: EmbedOptions): Promise<DocumentEmbeddings>;
  /** Embeds one search question. Some models format it differently from documents. */
  embedQuery(text: string, options?: EmbedOptions): Promise<QueryEmbedding>;
}
