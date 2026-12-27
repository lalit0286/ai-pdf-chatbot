import { z } from "zod";

export const DOCUMENT_STATUSES = ["PENDING", "PROCESSING", "READY", "FAILED"] as const;
export const documentStatusSchema = z.enum(DOCUMENT_STATUSES);
export type DocumentStatus = z.infer<typeof documentStatusSchema>;

/**
 * What the UI calls each status. PENDING is "Uploaded": the file is stored
 * and nothing processes it yet (that starts in Phase 5).
 */
export const DOCUMENT_STATUS_LABELS: Record<DocumentStatus, string> = {
  PENDING: "Uploaded",
  PROCESSING: "Processing",
  READY: "Ready",
  FAILED: "Failed",
};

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
