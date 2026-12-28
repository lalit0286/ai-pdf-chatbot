/**
 * Every way an embedding call can fail, as a small closed set the job system
 * can act on without knowing which provider was behind it.
 *
 * | kind               | temporary | meaning                                                |
 * | ------------------ | --------- | ------------------------------------------------------ |
 * | rate_limited       | yes       | 429: too many requests or tokens per minute            |
 * | server_error       | yes       | 5xx: the provider failed or is overloaded              |
 * | timeout            | yes       | no answer within the timeout                           |
 * | network            | yes       | connection refused, reset, DNS failure                 |
 * | cancelled          | yes       | our own signal aborted it (shutdown): run it again     |
 * | quota_exhausted    | no        | billing or a daily quota: waiting minutes will not fix |
 * | authentication     | no        | missing, wrong or unauthorized API key                 |
 * | invalid_request    | no        | the provider refused the request (bad model, empty...) |
 * | input_too_long     | no        | a text exceeds the model's input limit                 |
 * | invalid_response   | no        | wrong count, dimensions, order or non-finite numbers   |
 * | model_not_found    | no        | the server has no such model (e.g. not pulled locally) |
 *
 * "Temporary" means a later attempt can succeed with the same input. The
 * client retries only rate_limited and server_error itself; the job system
 * retries any temporary error later, and marks the work failed otherwise.
 *
 * Messages never contain the input text, vectors or API keys.
 */
export type EmbeddingErrorKind =
  | "rate_limited"
  | "server_error"
  | "timeout"
  | "network"
  | "cancelled"
  | "quota_exhausted"
  | "authentication"
  | "invalid_request"
  | "input_too_long"
  | "invalid_response"
  /** The server has no such model (a local server where it was never downloaded). */
  | "model_not_found";

const TEMPORARY: ReadonlySet<EmbeddingErrorKind> = new Set([
  "rate_limited",
  "server_error",
  "timeout",
  "network",
  "cancelled",
]);

export interface EmbeddingErrorDetails {
  provider?: string;
  /** HTTP status, when there was a response. */
  status?: number;
  /** How long the provider asked us to wait (Retry-After), in milliseconds. */
  retryAfterMs?: number;
  /** Requests made for this batch before giving up, retries included. */
  attempts?: number;
  /** Position of the offending input, for input errors. */
  inputIndex?: number;
  cause?: unknown;
}

export class EmbeddingError extends Error {
  readonly temporary: boolean;
  readonly provider: string | undefined;
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;
  readonly attempts: number | undefined;
  readonly inputIndex: number | undefined;

  constructor(
    readonly kind: EmbeddingErrorKind,
    message: string,
    details: EmbeddingErrorDetails = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = "EmbeddingError";
    this.temporary = TEMPORARY.has(kind);
    this.provider = details.provider;
    this.status = details.status;
    this.retryAfterMs = details.retryAfterMs;
    this.attempts = details.attempts;
    this.inputIndex = details.inputIndex;
  }

  /** A copy with more details, e.g. the attempt count once retries are over. */
  with(details: EmbeddingErrorDetails): EmbeddingError {
    return new EmbeddingError(this.kind, this.message, {
      provider: this.provider,
      status: this.status,
      retryAfterMs: this.retryAfterMs,
      attempts: this.attempts,
      inputIndex: this.inputIndex,
      cause: this.cause,
      ...details,
    });
  }
}

/** For the job system: retry later (true) or fail the work now (false). */
export function isTemporaryEmbeddingError(error: unknown): boolean {
  return error instanceof EmbeddingError && error.temporary;
}
