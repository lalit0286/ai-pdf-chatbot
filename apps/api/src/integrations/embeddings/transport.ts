import type { InputFormat, InputKind } from "./catalog";

/**
 * One provider's wire protocol: a single request for one batch, no retries,
 * no batching, no validation. The shared client (embedding-client.ts) does
 * all of that once, for every provider.
 */
export interface EmbeddingTransport {
  readonly provider: string;
  /** Host (and port) the vectors come from; part of the embedding space. */
  readonly endpoint: string;
  readonly model: string;
  readonly dimensions: number;
  readonly maxInputTokens: number;
  readonly maxBatchSize: number;
  readonly maxBatchTokens: number;
  readonly inputFormat: InputFormat;
  /**
   * True when the server is told to reject over-long input rather than cut
   * it (Gemini's autoTruncate: false). Otherwise only our own check stands
   * between a long text and silent truncation, so it keeps a wider margin.
   */
  readonly rejectsOverlongInput: boolean;
  embed(request: TransportRequest): Promise<TransportResult>;
}

export interface TransportRequest {
  /** Already formatted (prefixes added). Never empty, each within the limits. */
  texts: readonly string[];
  kind: InputKind;
  /** Aborts on cancellation and on the per-request timeout. */
  signal: AbortSignal;
}

export interface TransportResult {
  /** One per text, in request order. The client validates them. */
  vectors: unknown;
  /** Input tokens, when the provider reports them. */
  inputTokens: number | undefined;
}
