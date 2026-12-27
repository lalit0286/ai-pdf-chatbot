import {
  chunkListResponseSchema,
  documentListResponseSchema,
  documentResponseSchema,
  IN_PROGRESS_STATUSES,
  type ChunkListResponse,
  type DocumentDto,
  type DocumentListResponse,
  type DocumentResponse,
  type DocumentStatus,
} from "@pdf-chat/shared";
import { apiBlob, apiRequest } from "@/lib/api-client";

/** Every documents query starts with this key, so one invalidation refreshes them all. */
export const documentsKey = ["documents"] as const;

export interface DocumentListParams {
  page: number;
  pageSize: number;
  q?: string;
  status?: DocumentStatus;
}

export const documentListKey = (params: DocumentListParams) =>
  [...documentsKey, "list", params] as const;
export const documentKey = (id: string) => [...documentsKey, "one", id] as const;
export const documentFileKey = (id: string) => [...documentsKey, "file", id] as const;
export const documentChunksKey = (id: string, page: number) =>
  [...documentsKey, "chunks", id, page] as const;

/** How often to ask again while a document is queued or being processed. */
export const POLL_INTERVAL_MS = 2000;

export const isInProgress = (status: DocumentStatus) => IN_PROGRESS_STATUSES.includes(status);

/**
 * For TanStack Query's refetchInterval: poll only while one of these
 * documents is still moving, and stop as soon as none is. (Queries also stop
 * polling while the tab is hidden.)
 */
export const pollWhileInProgress = (documents: readonly DocumentDto[] | undefined) =>
  documents?.some((document) => isInProgress(document.status)) ? POLL_INTERVAL_MS : false;

export function listDocuments(
  { page, pageSize, q, status }: DocumentListParams,
  signal?: AbortSignal,
): Promise<DocumentListResponse> {
  const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
  if (q) query.set("q", q);
  if (status) query.set("status", status);
  return apiRequest(`/api/documents?${query}`, documentListResponseSchema, { signal });
}

export function getDocument(id: string, signal?: AbortSignal): Promise<DocumentResponse> {
  return apiRequest(`/api/documents/${encodeURIComponent(id)}`, documentResponseSchema, {
    signal,
  });
}

/** Queues a failed document again. Harmless if it is already queued. */
export function retryDocument(id: string): Promise<DocumentResponse> {
  return apiRequest(`/api/documents/${encodeURIComponent(id)}/retry`, documentResponseSchema, {
    method: "POST",
  });
}

export const CHUNK_PAGE_SIZE = 20;

export function listChunks(
  id: string,
  page: number,
  signal?: AbortSignal,
): Promise<ChunkListResponse> {
  const query = new URLSearchParams({ page: String(page), pageSize: String(CHUNK_PAGE_SIZE) });
  return apiRequest(
    `/api/documents/${encodeURIComponent(id)}/chunks?${query}`,
    chunkListResponseSchema,
    { signal },
  );
}

export function deleteDocument(id: string): Promise<void> {
  return apiRequest(`/api/documents/${encodeURIComponent(id)}`, null, { method: "DELETE" });
}

/**
 * The PDF's bytes, typed as a PDF whatever the response said, so a blob: URL
 * made from it can only ever open in the PDF viewer.
 */
export async function getDocumentFile(id: string, signal?: AbortSignal): Promise<Blob> {
  const blob = await apiBlob(`/api/documents/${encodeURIComponent(id)}/file`, { signal });
  return new Blob([blob], { type: "application/pdf" });
}
