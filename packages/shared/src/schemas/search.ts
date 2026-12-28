import { z } from "zod";

/** Longest question accepted, in characters. */
export const SEARCH_QUESTION_MAX_LENGTH = 1000;
/** Most passages a caller may ask for. */
export const SEARCH_TOP_K_MAX = 20;
/** Most documents one search may be limited to. */
export const SEARCH_DOCUMENTS_MAX = 100;

/** Body of POST /api/search. */
export const searchRequestSchema = z.object({
  question: z
    .string()
    .trim()
    .min(1, { error: "Type a question." })
    .max(SEARCH_QUESTION_MAX_LENGTH, {
      error: `Keep the question under ${SEARCH_QUESTION_MAX_LENGTH} characters.`,
    }),
  /** Only these documents. Omitted: all of the user's searchable documents. */
  documentIds: z.array(z.uuid()).min(1).max(SEARCH_DOCUMENTS_MAX).optional(),
  /** How many chunks to fetch before joining neighbours. Omitted: the server's setting. */
  topK: z.number().int().min(1).max(SEARCH_TOP_K_MAX).optional(),
});
export type SearchRequest = z.infer<typeof searchRequestSchema>;

export const searchPassageSchema = z.object({
  documentId: z.uuid(),
  filename: z.string(),
  /** 1-based. A passage never spans pages. */
  pageNumber: z.number().int().positive(),
  /** The chunks it was joined from, in page order. */
  chunkIds: z.array(z.uuid()).min(1),
  firstChunkIndex: z.number().int().nonnegative(),
  lastChunkIndex: z.number().int().nonnegative(),
  /** The document's own text, never cut or rewritten. */
  text: z.string(),
  /** Cosine similarity to the question, -1 to 1: compare within one search only. */
  score: z.number().min(-1).max(1),
});
export type SearchPassage = z.infer<typeof searchPassageSchema>;

/** Why a document the user has was not searched. */
export const NOT_SEARCHED_REASONS = ["processing", "failed", "needs_reindex"] as const;
export const notSearchedDocumentSchema = z.object({
  id: z.uuid(),
  filename: z.string(),
  reason: z.enum(NOT_SEARCHED_REASONS),
});
export type NotSearchedDocument = z.infer<typeof notSearchedDocumentSchema>;

/**
 * - ok: passages were found.
 * - no_relevant_matches: documents were searched, but nothing scored above
 *   the minimum (the question is probably not about these documents).
 * - no_documents: nothing could be searched: no READY documents, or none
 *   embedded with the current model.
 */
export const SEARCH_STATUSES = ["ok", "no_relevant_matches", "no_documents"] as const;

export const searchResponseSchema = z.object({
  status: z.enum(SEARCH_STATUSES),
  /** Best first. */
  passages: z.array(searchPassageSchema),
  /** How many documents were searched. */
  searchedDocuments: z.number().int().nonnegative(),
  notSearched: z.array(notSearchedDocumentSchema),
  /** Matches below this were dropped; null when the model has no measured minimum. */
  minScore: z.number().nullable(),
  /** The best match's score, even when below minScore; null when nothing was searched. */
  bestScore: z.number().nullable(),
  timings: z.object({
    embeddingMs: z.number().nonnegative(),
    searchMs: z.number().nonnegative(),
    totalMs: z.number().nonnegative(),
  }),
});
export type SearchResponse = z.infer<typeof searchResponseSchema>;
