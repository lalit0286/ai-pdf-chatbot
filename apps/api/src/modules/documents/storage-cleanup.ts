import {
  findExistingStorageKeys,
  listStoredDocumentsAfter,
  type DatabaseClient,
} from "@pdf-chat/database";
import type { FileStorage, StoredObject } from "../../storage/file-storage";

/** Where document files live in storage. */
export const DOCUMENTS_PREFIX = "documents";

/**
 * Anything younger than this is left alone: it may belong to an upload still
 * in progress (stored, its row not yet inserted) or one still streaming.
 */
export const DEFAULT_MIN_AGE_MS = 60 * 60_000;

const BATCH = 500;

export interface MissingFile {
  documentId: string;
  userId: string;
  storageKey: string;
}

export interface StorageReport {
  /** Stored files no document points at. Safe to delete. */
  orphanFiles: StoredObject[];
  /** Partial uploads left by a crash. Safe to delete. */
  staleIncomplete: StoredObject[];
  /** Documents whose file is gone. Reported only: see README. */
  missingFiles: MissingFile[];
  /** Files skipped for being newer than the minimum age. */
  skippedRecent: number;
}

export interface CleanupOptions {
  db: DatabaseClient;
  storage: FileStorage;
  minAgeMs?: number;
  now?: Date;
}

async function* batches<T>(items: AsyncIterable<T>, size: number): AsyncIterable<T[]> {
  let batch: T[] = [];
  for await (const item of items) {
    batch.push(item);
    if (batch.length >= size) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length > 0) yield batch;
}

/** Compares storage with the documents table. Changes nothing. */
export async function inspectStorage({
  db,
  storage,
  minAgeMs = DEFAULT_MIN_AGE_MS,
  now = new Date(),
}: CleanupOptions): Promise<StorageReport> {
  const cutoff = now.getTime() - minAgeMs;
  const report: StorageReport = {
    orphanFiles: [],
    staleIncomplete: [],
    missingFiles: [],
    skippedRecent: 0,
  };

  for await (const batch of batches(storage.list(DOCUMENTS_PREFIX), BATCH)) {
    const old = batch.filter((file) => file.modifiedAt.getTime() <= cutoff);
    report.skippedRecent += batch.length - old.length;
    const known = await findExistingStorageKeys(
      db,
      old.map((file) => file.key),
    );
    report.orphanFiles.push(...old.filter((file) => !known.has(file.key)));
  }

  for await (const part of storage.listIncomplete()) {
    if (part.modifiedAt.getTime() <= cutoff) report.staleIncomplete.push(part);
    else report.skippedRecent += 1;
  }

  // A row is inserted only after its file is stored, and deleted before its
  // file is: an upload or delete in progress never shows up here.
  let after: string | null = null;
  for (;;) {
    const rows = await listStoredDocumentsAfter(db, after, BATCH);
    for (const row of rows) {
      if (!(await storage.exists(row.storageKey))) {
        report.missingFiles.push({
          documentId: row.id,
          userId: row.userId,
          storageKey: row.storageKey,
        });
      }
    }
    const last = rows.at(-1);
    if (!last || rows.length < BATCH) break;
    after = last.id;
  }

  return report;
}

/**
 * Deletes what the report found safe to delete. Each file is checked again
 * just before it goes, so a row created since the report keeps its file.
 */
export async function applyCleanup(
  { db, storage }: Pick<CleanupOptions, "db" | "storage">,
  report: StorageReport,
): Promise<{ deletedFiles: number; deletedIncomplete: number }> {
  let deletedFiles = 0;
  for (const file of report.orphanFiles) {
    const stillOrphan = (await findExistingStorageKeys(db, [file.key])).size === 0;
    if (!stillOrphan) continue;
    await storage.delete(file.key);
    deletedFiles += 1;
  }
  for (const part of report.staleIncomplete) await storage.deleteIncomplete(part.key);
  return { deletedFiles, deletedIncomplete: report.staleIncomplete.length };
}
