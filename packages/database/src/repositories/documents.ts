// Ownership-scoped access to documents. Every function takes the caller's
// userId and filters by it in the query itself, so another user's document is
// indistinguishable from a missing one: both give null.
import type { DatabaseClient } from "../client";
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
): Promise<DeletedDocument | null> {
  return nullIfNotFound(
    db.document.delete({
      where: { id_userId: { id: documentId, userId } },
      select: { id: true, storageKey: true },
    }),
  );
}
