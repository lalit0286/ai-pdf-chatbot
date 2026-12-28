import {
  searchResponseSchema,
  type NotSearchedDocument,
  type SearchPassage,
  type SearchRequest,
  type SearchResponse,
} from "@pdf-chat/shared";
import { apiRequest } from "@/lib/api-client";
import { jsonBody } from "@/lib/http";

/**
 * POST, so the question never appears in a URL, the browser history or a
 * server log. Aborting the signal cancels the search on the server too.
 */
export function searchDocuments(
  body: SearchRequest,
  signal?: AbortSignal,
): Promise<SearchResponse> {
  return apiRequest("/api/search", searchResponseSchema, { ...jsonBody(body), signal });
}

/** Where a passage comes from, opening the preview at its page. */
export const passageHref = (passage: Pick<SearchPassage, "documentId" | "pageNumber">) =>
  `/documents/${encodeURIComponent(passage.documentId)}?page=${passage.pageNumber}`;

/**
 * Three decimals, as the command-line tools print them: with two, a score of
 * 0.199 and a minimum of 0.2 would both read "0.20".
 */
export const formatScore = (score: number) => score.toFixed(3);

export const NOT_SEARCHED_LABELS: Record<NotSearchedDocument["reason"], string> = {
  processing: "still being processed",
  failed: "processing failed",
  needs_reindex: "needs reindexing",
};

/** "a.pdf (still being processed), b.pdf (needs reindexing)": for the notice under the results. */
export function describeNotSearched(documents: readonly NotSearchedDocument[]): string {
  return documents
    .map((document) => `${document.filename} (${NOT_SEARCHED_LABELS[document.reason]})`)
    .join(", ");
}
