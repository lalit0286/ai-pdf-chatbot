import { randomUUID } from "node:crypto";
import {
  createDocumentWithinQuota,
  deleteDocument,
  findDocument,
  getStorageUsage,
  listChunks,
  requeueFailedDocument,
  searchDocuments,
  type DatabaseClient,
  type Document,
} from "@pdf-chat/database";
import {
  chunkingSettingsSchema,
  type ChunkListQuery,
  type ChunkListResponse,
  type DocumentDto,
  type DocumentListQuery,
  type DocumentListResponse,
  type StorageUsage,
} from "@pdf-chat/shared";
import type { Logger } from "pino";
import { z } from "zod";
import type { Env } from "../../config/env";
import { QueueNotReadyError, type JobQueue } from "../../jobs/job-queue";
import type { FileStorage } from "../../storage/file-storage";
import { AppError } from "../../utils/app-error";
import type { ReceivedUpload } from "./receive-upload";

export type DocumentsEnv = Pick<Env, "UPLOAD_MAX_BYTES" | "USER_STORAGE_QUOTA_BYTES">;

export interface DocumentsServiceDependencies {
  db: DatabaseClient;
  storage: FileStorage;
  env: DocumentsEnv;
  queue: Pick<JobQueue, "enqueueProcessing">;
}

/** Storage keys are random: nothing in them comes from the user. */
export function newStorageKey(): string {
  return `documents/${randomUUID()}.pdf`;
}

/** The API's view of a document. Leaves out storageKey and originalFilename. */
export function toDocumentDto(document: Document): DocumentDto {
  return {
    id: document.id,
    filename: document.filename,
    mimeType: document.mimeType,
    fileSize: document.fileSize,
    status: document.status,
    pageCount: document.pageCount,
    // Written by the worker for users to read; technical details stay in the logs.
    processingError: document.status === "FAILED" ? document.processingError : null,
    createdAt: document.createdAt.toISOString(),
    updatedAt: document.updatedAt.toISOString(),
  };
}

/** The queue not started yet (database down at startup) is a 503, not a 500. */
function queueUnavailable(error: unknown): unknown {
  return error instanceof QueueNotReadyError
    ? new AppError(
        "SERVICE_UNAVAILABLE",
        "Processing is briefly unavailable. Please try again in a moment.",
      )
    : error;
}

const notFound = () => new AppError("NOT_FOUND", "Document not found.");

/** Not a UUID cannot be a document: the same 404 as a missing one, no query. */
function parseId(id: string): string {
  const parsed = z.uuid().safeParse(id);
  if (!parsed.success) throw notFound();
  return parsed.data;
}

export function quotaExceeded(quotaBytes: number): AppError {
  const megabytes = Math.round((quotaBytes / 1024 ** 2) * 10) / 10;
  return new AppError(
    "QUOTA_EXCEEDED",
    `This upload would take you over your ${megabytes} MB storage limit. Delete some documents and try again.`,
  );
}

export function createDocumentsService({ db, storage, env, queue }: DocumentsServiceDependencies) {
  async function usage(userId: string): Promise<StorageUsage> {
    return {
      usedBytes: await getStorageUsage(db, userId),
      quotaBytes: env.USER_STORAGE_QUOTA_BYTES,
      maxUploadBytes: env.UPLOAD_MAX_BYTES,
    };
  }

  return {
    usage,

    /**
     * Records a stored upload, if it fits the quota, and queues its
     * processing in the same transaction: a crash can never leave a document
     * without a job, or a job without a document. The file is already in
     * storage; if the row is not created, for whatever reason, the file is
     * removed again so nothing is left without a row.
     */
    async record(userId: string, upload: ReceivedUpload, log: Logger): Promise<DocumentDto> {
      let result;
      try {
        result = await createDocumentWithinQuota(
          db,
          userId,
          upload,
          env.USER_STORAGE_QUOTA_BYTES,
          async (tx, document) => {
            await queue.enqueueProcessing(document.id, tx);
          },
        );
      } catch (error) {
        await removeFile(upload.storageKey, log, "after a failed insert");
        throw queueUnavailable(error);
      }
      if (result.status === "quota_exceeded") {
        await removeFile(upload.storageKey, log, "over quota");
        throw quotaExceeded(env.USER_STORAGE_QUOTA_BYTES);
      }
      return toDocumentDto(result.document);
    },

    async list(userId: string, query: DocumentListQuery): Promise<DocumentListResponse> {
      const [{ items, total }, storageUsage] = await Promise.all([
        searchDocuments(db, userId, {
          page: query.page,
          pageSize: query.pageSize,
          ...(query.q && { query: query.q }),
          ...(query.status && { status: query.status }),
        }),
        usage(userId),
      ]);
      return {
        items: items.map(toDocumentDto),
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages: Math.ceil(total / query.pageSize),
        storage: storageUsage,
      };
    },

    /** The row, storageKey included: for this module's own use only. */
    async find(userId: string, id: string): Promise<Document> {
      const document = await findDocument(db, userId, parseId(id));
      if (!document) throw notFound();
      return document;
    },

    /**
     * Sends a failed document back to the queue. Repeating the call while it
     * is queued or processing changes nothing, so a double click is safe.
     */
    async retry(userId: string, id: string, log: Logger): Promise<DocumentDto> {
      const documentId = parseId(id);
      const result = await requeueFailedDocument(db, userId, documentId, async (tx) => {
        const queued = await queue.enqueueProcessing(documentId, tx);
        // The previous job may still be finishing: the recovery sweep queues
        // the document once it is done, within a few minutes.
        if (!queued) log.info({ documentId }, "retry: previous job still active");
      }).catch((error: unknown) => {
        throw queueUnavailable(error);
      });
      if (result === "not_found") throw notFound();
      if (result === "not_failed") {
        throw new AppError("CONFLICT", "Only documents that failed to process can be retried.");
      }
      const document = await findDocument(db, userId, documentId);
      if (!document) throw notFound();
      return toDocumentDto(document);
    },

    /** The document's chunks, a page at a time, with the settings that made them. */
    async chunks(userId: string, id: string, query: ChunkListQuery): Promise<ChunkListResponse> {
      const documentId = parseId(id);
      const document = await findDocument(db, userId, documentId);
      if (!document) throw notFound();
      const page = await listChunks(db, userId, documentId, query);
      if (!page) throw notFound();
      const settings = chunkingSettingsSchema.safeParse(document.chunkingSettings);
      return {
        items: page.items.map((chunk) => ({
          id: chunk.id,
          index: chunk.chunkIndex,
          pageNumber: chunk.pageNumber,
          text: chunk.content,
          startOffset: chunk.startOffset,
          endOffset: chunk.endOffset,
          length: chunk.length,
          overlap: chunk.overlap,
        })),
        page: query.page,
        pageSize: query.pageSize,
        total: page.total,
        totalPages: Math.ceil(page.total / query.pageSize),
        chunkingSettings: settings.success ? settings.data : null,
      };
    },

    /**
     * Deletes the row, then the file. The user sees the document gone even
     * if removing the file fails; that failure is logged with the key, and
     * the file is then an orphan that `pnpm storage:cleanup` finds.
     */
    async remove(userId: string, id: string, log: Logger): Promise<void> {
      const deleted = await deleteDocument(db, userId, parseId(id));
      if (!deleted) throw notFound();
      await removeFile(deleted.storageKey, log, "after deleting its document", deleted.id);
    },
  };

  async function removeFile(
    storageKey: string,
    log: Logger,
    reason: string,
    documentId?: string,
  ): Promise<void> {
    try {
      await storage.delete(storageKey);
    } catch (error) {
      log.error(
        { err: error, storageKey, documentId, recovery: "pnpm storage:cleanup --apply" },
        `failed to delete stored file ${reason}; it is now an orphan`,
      );
    }
  }
}

export type DocumentsService = ReturnType<typeof createDocumentsService>;
