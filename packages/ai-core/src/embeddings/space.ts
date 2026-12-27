import type { EmbeddingModelInfo } from "./provider";

/**
 * Bumped if what the client does to vectors changes (today: L2-normalizing
 * every vector it returns), since that changes stored vectors too.
 */
export const EMBEDDING_SPACE_VERSION = 1;

export type EmbeddingSpaceParts = Pick<
  EmbeddingModelInfo,
  "provider" | "endpoint" | "model" | "dimensions" | "inputFormat"
>;

/**
 * A stable name for "vectors that can be compared with each other".
 *
 * Two vectors are comparable only if the same model, at the same dimensions,
 * embedded texts prepared the same way. Any difference gives a different id:
 *
 *   embedding-space/v1/provider=gemini/endpoint=generativelanguage.googleapis.com/
 *     model=gemini-embedding-2/dimensions=768/input=gemini-task-prefix-v1/normalized=l2
 *
 * Phase 7 stores it with every vector, and searches only vectors whose id
 * equals the current provider's. The endpoint is included because the same
 * model name on two servers is not guaranteed to be the same weights: a
 * false "different" only costs a re-embedding, a false "same" gives wrong
 * answers silently.
 */
export function embeddingSpaceId(parts: EmbeddingSpaceParts): string {
  if (!Number.isInteger(parts.dimensions) || parts.dimensions < 1) {
    throw new Error("dimensions must be a positive whole number");
  }
  const fields: [string, string][] = [
    ["provider", parts.provider],
    ["endpoint", parts.endpoint],
    ["model", parts.model],
    ["dimensions", String(parts.dimensions)],
    ["input", parts.inputFormat],
    ["normalized", "l2"],
  ];
  for (const [name, value] of fields) {
    if (value.trim() === "") throw new Error(`embedding space ${name} must not be empty`);
  }
  // encodeURIComponent keeps "/" and "=" inside values from changing the shape.
  const encoded = fields.map(([name, value]) => `${name}=${encodeURIComponent(value)}`);
  return `embedding-space/v${EMBEDDING_SPACE_VERSION}/${encoded.join("/")}`;
}
