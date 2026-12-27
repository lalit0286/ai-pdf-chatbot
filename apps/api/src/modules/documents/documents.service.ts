import { randomUUID } from "node:crypto";
import {
  createDocumentWithinQuota,
  deleteDocument,
  findDocument,
  getStorageUsage,
  searchDocuments,
  type DatabaseClient,
  type Document,
} from "@pdf-chat/database";
import type {
  DocumentDto,
  DocumentListQuery,
  DocumentListResponse,
  StorageUsage,
} from "@pdf-chat/shared";
import type { Logger } from "pino";
import { z } from "zod";
import type { Env } from "../../config/env";
import type { FileStorage } from "../../storage/file-storage";
import { AppError } from "../../utils/app-error";
import type { ReceivedUpload } from "./receive-upload";

export type DocumentsEnv = Pick<Env, "UPLOAD_MAX_BYTES" | "USER_STORAGE_QUOTA_BYTES">;

export interface DocumentsServiceDependencies {
  db: DatabaseClient;
  storage: FileStorage;
  env: DocumentsEnv;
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
    createdAt: document.createdAt.toISOString(),
    updatedAt: document.updatedAt.toISOString(),
  };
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

export function createDocumentsService({ db, storage, env }: DocumentsServiceDependencies) {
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
     * Records a stored upload, if it fits the quota. The file is already in
     * storage; if the row is not created, for whatever reason, the file is
     * removed again so nothing is left without a row.
     */
    async record(userId: string, upload: ReceivedUpload, log: Logger): Promise<DocumentDto> {
      let result;
      try {
        result = await createDocumentWithinQuota(db, userId, upload, env.USER_STORAGE_QUOTA_BYTES);
      } catch (error) {
        await removeFile(upload.storageKey, log, "after a failed insert");
        throw error;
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
