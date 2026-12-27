import { z } from "zod";

export const DOCUMENT_STATUSES = ["PENDING", "PROCESSING", "EXTRACTED", "READY", "FAILED"] as const;
export const documentStatusSchema = z.enum(DOCUMENT_STATUSES);
export type DocumentStatus = z.infer<typeof documentStatusSchema>;

/**
 * What the UI calls each status. EXTRACTED is the end of processing for now:
 * the text is extracted and chunked, but nothing can search it until
 * embeddings (Phase 6) and vector search (Phase 7) exist, so it must not
 * read as "ready".
 */
export const DOCUMENT_STATUS_LABELS: Record<DocumentStatus, string> = {
  PENDING: "Queued",
  PROCESSING: "Extracting text",
  EXTRACTED: "Text extracted",
  READY: "Ready",
  FAILED: "Failed",
};

/** Statuses that will change on their own: the UI polls while any is shown. */
export const IN_PROGRESS_STATUSES: readonly DocumentStatus[] = ["PENDING", "PROCESSING"];

/** The only type accepted for upload. */
export const PDF_MIME_TYPE = "application/pdf";

/**
 * A document as the API returns it. Deliberately without storageKey (an
 * internal detail) and originalFilename (raw client input, kept for audit).
 */
export const documentSchema = z.object({
  id: z.uuid(),
  /** Cleaned for display: safe to show, never used as a path. */
  filename: z.string(),
  mimeType: z.string(),
  /** Bytes. */
  fileSize: z.number().int().nonnegative(),
  status: documentStatusSchema,
  /** Known once the text is extracted. */
  pageCount: z.number().int().nonnegative().nullable(),
  /** Why processing failed, worded for users. Only when status is FAILED. */
  processingError: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type DocumentDto = z.infer<typeof documentSchema>;

export const documentResponseSchema = z.object({ document: documentSchema });
export type DocumentResponse = z.infer<typeof documentResponseSchema>;

export const DOCUMENT_PAGE_SIZE_MAX = 100;

/** Query string of GET /api/documents. */
export const documentListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(DOCUMENT_PAGE_SIZE_MAX).default(20),
  /** Case-insensitive part of the filename. Blank means no filter. */
  q: z
    .string()
    .trim()
    .max(200)
    .optional()
    .transform((value) => value || undefined),
  status: documentStatusSchema.optional(),
});
export type DocumentListQuery = z.infer<typeof documentListQuerySchema>;

export const storageUsageSchema = z.object({
  usedBytes: z.number().int().nonnegative(),
  quotaBytes: z.number().int().positive(),
  /** Largest single upload accepted. */
  maxUploadBytes: z.number().int().positive(),
});
export type StorageUsage = z.infer<typeof storageUsageSchema>;

export const documentListResponseSchema = z.object({
  items: z.array(documentSchema),
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
  /** Documents matching the filters, across all pages. */
  total: z.number().int().nonnegative(),
  totalPages: z.number().int().nonnegative(),
  /** For the whole account, regardless of filters. */
  storage: storageUsageSchema,
});
export type DocumentListResponse = z.infer<typeof documentListResponseSchema>;

export const CHUNK_PAGE_SIZE_MAX = 100;

/** Query string of GET /api/documents/:id/chunks. */
export const chunkListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(CHUNK_PAGE_SIZE_MAX).default(20),
});
export type ChunkListQuery = z.infer<typeof chunkListQuerySchema>;

export const chunkSchema = z.object({
  id: z.uuid(),
  /** 0-based position in the document. */
  index: z.number().int().nonnegative(),
  /** 1-based. Chunks never span pages. */
  pageNumber: z.number().int().positive(),
  text: z.string(),
  /** UTF-16 offsets into the page's cleaned text. */
  startOffset: z.number().int().nonnegative(),
  endOffset: z.number().int().positive(),
  /** In the unit of chunkingSettings.lengthUnit. */
  length: z.number().int().nonnegative(),
  /** How many UTF-16 units at the start of `text` repeat the previous chunk. */
  overlap: z.number().int().nonnegative(),
});
export type ChunkDto = z.infer<typeof chunkSchema>;

export const chunkingSettingsSchema = z.object({
  size: z.number().int().positive(),
  overlap: z.number().int().nonnegative(),
  lengthUnit: z.string(),
  version: z.number().int().positive(),
});
export type ChunkingSettingsDto = z.infer<typeof chunkingSettingsSchema>;

export const chunkListResponseSchema = z.object({
  items: z.array(chunkSchema),
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
  total: z.number().int().nonnegative(),
  totalPages: z.number().int().nonnegative(),
  /** The settings that produced these chunks; null before any were made. */
  chunkingSettings: chunkingSettingsSchema.nullable(),
});
export type ChunkListResponse = z.infer<typeof chunkListResponseSchema>;
