// Ownership-scoped access to documents. Every function takes the caller's
// userId and filters by it in the query itself, so another user's document is
// indistinguishable from a missing one: both give null.
import type { DatabaseClient, TransactionClient } from "../client";
import { nullIfNotFound } from "../errors";
import type { Document, DocumentStatus } from "../generated/prisma/client";
import { pageSize, toPage, type Page, type PageOptions } from "../pagination";

export interface NewDocument {
  filename: string;
  originalFilename: string;
  mimeType: string;
  fileSize: number;
  storageKey: string;
}

/** Fields that may change after upload: a rename, or processing progress. */
export interface DocumentChanges {
  filename?: string;
  status?: DocumentStatus;
  pageCount?: number | null;
  processingError?: string | null;
}

/** What the caller needs to remove the file and vectors after a delete. */
export interface DeletedDocument {
  id: string;
  storageKey: string;
}

export function createDocument(
  db: DatabaseClient,
  userId: string,
  input: NewDocument,
): Promise<Document> {
  return db.document.create({ data: { ...input, userId } });
}

export function findDocument(
  db: DatabaseClient,
  userId: string,
  documentId: string,
): Promise<Document | null> {
  return db.document.findUnique({ where: { id_userId: { id: documentId, userId } } });
}

/** The user's documents, newest first. Uses documents_user_id_created_at_id_idx. */
export async function listDocuments(
  db: DatabaseClient,
  userId: string,
  { limit, cursor }: PageOptions = {},
): Promise<Page<Document>> {
  const size = pageSize(limit);
  const rows = await db.document.findMany({
    where: {
      userId,
      ...(cursor && {
        OR: [{ createdAt: { lt: cursor.at } }, { createdAt: cursor.at, id: { lt: cursor.id } }],
      }),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: size + 1,
  });
  return toPage(rows, size, (row) => row.createdAt);
}

export function updateDocument(
  db: DatabaseClient,
  userId: string,
  documentId: string,
  changes: DocumentChanges,
): Promise<Document | null> {
  return nullIfNotFound(
    db.document.update({ where: { id_userId: { id: documentId, userId } }, data: changes }),
  );
}

/**
 * Deletes the row; chunks and conversation links go with it (ON DELETE
 * CASCADE). The stored file and the vectors are outside PostgreSQL, so the
 * caller must remove them using the returned storageKey and id. Deleting the
 * row first means the document disappears for the user at once; if the
 * cleanup fails, what is left is an orphaned file, never a broken row.
 */
export function deleteDocument(
  db: DatabaseClient,
  userId: string,
  documentId: string,
  /**
   * Runs in the same transaction after the row is deleted: queues the
   * cleanup of the document's vectors, so the cleanup exists if and only if
   * the delete commits.
   */
  afterDelete?: (tx: TransactionClient, deleted: DeletedDocument) => Promise<void>,
): Promise<DeletedDocument | null> {
  const remove = (client: DatabaseClient | TransactionClient) =>
    client.document.delete({
      where: { id_userId: { id: documentId, userId } },
      select: { id: true, storageKey: true },
    });
  if (!afterDelete) return nullIfNotFound(remove(db));
  return nullIfNotFound(
    db.$transaction(async (tx) => {
      const deleted = await remove(tx);
      await afterDelete(tx, deleted);
      return deleted;
    }),
  );
}

// --- uploads, search and storage accounting (Phase 4) ------------------------

export type CreateWithinQuotaResult =
  { status: "created"; document: Document } | { status: "quota_exceeded"; usedBytes: number };

/**
 * Inserts the document only if the user's stored bytes plus this file fit in
 * `quotaBytes`. The user's row is locked first (SELECT … FOR UPDATE), so
 * simultaneous uploads by one user check and insert one after another: two
 * of them can never both see the same "used" total and together overshoot.
 */
export function createDocumentWithinQuota(
  db: DatabaseClient,
  userId: string,
  input: NewDocument,
  quotaBytes: number,
  /**
   * Runs inside the same transaction, after the insert: the caller queues the
   * processing job here, so the document and its job commit together or not
   * at all. If it throws, the document is not created.
   */
  afterInsert?: (tx: TransactionClient, document: Document) => Promise<void>,
): Promise<CreateWithinQuotaResult> {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
    const usedBytes = await sumFileSizes(tx, userId);
    if (usedBytes + input.fileSize > quotaBytes) return { status: "quota_exceeded", usedBytes };
    const document = await tx.document.create({ data: { ...input, userId } });
    await afterInsert?.(tx, document);
    return { status: "created", document };
  });
}

async function sumFileSizes(db: Pick<DatabaseClient, "document">, userId: string): Promise<number> {
  const { _sum } = await db.document.aggregate({ where: { userId }, _sum: { fileSize: true } });
  return _sum.fileSize ?? 0;
}

/** Bytes the user's documents take up in storage. */
export function getStorageUsage(db: DatabaseClient, userId: string): Promise<number> {
  return sumFileSizes(db, userId);
}

export interface DocumentSearch {
  /** 1-based. */
  page: number;
  pageSize: number;
  /** Case-insensitive substring of the display filename. */
  query?: string;
  status?: DocumentStatus;
}

export interface DocumentSearchResult {
  items: Document[];
  total: number;
}

/** `%`, `_` and `\` are wildcards or escapes in LIKE: match them literally. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * The user's documents, newest first, a page at a time. Page numbers (rather
 * than the keyset cursor of listDocuments) because the UI shows "page 2 of 5"
 * and keeps the page in the URL. The user_id filter uses
 * documents_user_id_created_at_id_idx; the filename match is a scan within
 * the user's own documents.
 */
export async function searchDocuments(
  db: DatabaseClient,
  userId: string,
  { page, pageSize, query, status }: DocumentSearch,
): Promise<DocumentSearchResult> {
  const where = {
    userId,
    ...(status && { status }),
    ...(query && {
      filename: { contains: escapeLike(query), mode: "insensitive" as const },
    }),
  };
  const [items, total] = await db.$transaction([
    db.document.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    db.document.count({ where }),
  ]);
  return { items, total };
}

/** Of the given storage keys, those that belong to a document. For the cleanup command. */
export async function findExistingStorageKeys(
  db: DatabaseClient,
  storageKeys: string[],
): Promise<Set<string>> {
  if (storageKeys.length === 0) return new Set();
  const rows = await db.document.findMany({
    where: { storageKey: { in: storageKeys } },
    select: { storageKey: true },
  });
  return new Set(rows.map((row) => row.storageKey));
}

/** All documents in ID order, a batch at a time. For the cleanup command. */
export function listStoredDocumentsAfter(
  db: DatabaseClient,
  afterId: string | null,
  take: number,
): Promise<{ id: string; userId: string; storageKey: string; createdAt: Date }[]> {
  return db.document.findMany({
    ...(afterId && { where: { id: { gt: afterId } } }),
    orderBy: { id: "asc" },
    take,
    select: { id: true, userId: true, storageKey: true, createdAt: true },
  });
}
