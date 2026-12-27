/**
 * Stable, machine-readable error codes. Clients branch on these, never on the
 * human-readable message.
 */
export const ERROR_CODES = [
  "BAD_REQUEST",
  "VALIDATION_ERROR",
  /** Missing, expired or invalid access token, or an unusable refresh token. */
  "UNAUTHORIZED",
  /** Wrong email or password. The same code for both, so accounts cannot be probed. */
  "INVALID_CREDENTIALS",
  /** The request came from an origin that may not call this endpoint. */
  "FORBIDDEN",
  "NOT_FOUND",
  /** For example, registering an email that already has an account. */
  "CONFLICT",
  "PAYLOAD_TOO_LARGE",
  /** The upload would take the account over its storage quota. */
  "QUOTA_EXCEEDED",
  /** The upload is not a PDF (declared type). */
  "UNSUPPORTED_MEDIA_TYPE",
  /** The upload claims to be a PDF but is empty, not a PDF, or cut short. */
  "INVALID_FILE",
  /** The Range header asks for bytes outside the file. */
  "RANGE_NOT_SATISFIABLE",
  "RATE_LIMITED",
  "INTERNAL_ERROR",
  "SERVICE_UNAVAILABLE",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];
