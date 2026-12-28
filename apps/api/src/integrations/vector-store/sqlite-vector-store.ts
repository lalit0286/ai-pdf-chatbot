import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import {
  checkQuery,
  checkRecords,
  settle,
  throwIfCancelled,
  TopK,
  unitCosine,
  VectorStoreError,
  type DeleteOptions,
  type StoredVectorKey,
  type StoreOptions,
  type VectorMatch,
  type VectorQuery,
  type VectorRecord,
  type VectorStore,
} from "@pdf-chat/ai-core";

/**
 * A local development vector store: one SQLite file, through Node's built-in
 * `node:sqlite` (no native module to compile, so it works the same on macOS,
 * Linux and Windows).
 *
 * - Several processes at once: the API and the worker open the same file.
 *   WAL mode lets readers carry on while one writer writes; writers wait for
 *   each other up to the busy timeout.
 * - Exact search, by brute force: every vector of the user (in the space,
 *   and the chosen documents) is read and scored, using Phase 6's vector
 *   functions. Simple to read, perfect recall, and slow at scale: see the
 *   README for measured times.
 * - Vectors are stored as 32-bit floats (4 bytes per dimension: 3 KB for
 *   768), normalized to length 1, so cosine similarity is their dot product.
 *
 * Not for production: one machine only (WAL needs shared memory, so never on
 * a network drive), no index, and every search reads the user's whole set.
 */
export interface SqliteVectorStoreOptions {
  /** The database file. Its folder is created if missing. */
  path: string;
  /** How long a write waits for another process's write. Default 5 s. */
  busyTimeoutMs?: number;
}

/** Bumped when the tables change; an older file is refused, not silently misread. */
const SCHEMA_VERSION = 1;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS spaces (
    space      TEXT PRIMARY KEY,
    dimensions INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS vectors (
    chunk_id    TEXT NOT NULL,
    space       TEXT NOT NULL REFERENCES spaces (space),
    document_id TEXT NOT NULL,
    user_id     TEXT NOT NULL,
    vector      BLOB NOT NULL,
    updated_at  INTEGER NOT NULL,
    PRIMARY KEY (chunk_id, space)
  ) STRICT;
  -- Every search filters on user and space first.
  CREATE INDEX IF NOT EXISTS vectors_by_user ON vectors (user_id, space, document_id);
  CREATE INDEX IF NOT EXISTS vectors_by_document ON vectors (document_id);
`;

/** SQLite result codes that mean "someone else holds the lock". */
const BUSY_CODES = new Set([5, 6]);

function sqliteCode(error: unknown): number | undefined {
  return error instanceof Error && "errcode" in error && typeof error.errcode === "number"
    ? error.errcode
    : undefined;
}

/** Any SQLite failure is the store being unusable for now (locked, disk, file). */
function unavailable(error: unknown, what: string): VectorStoreError {
  if (error instanceof VectorStoreError) return error;
  const code = sqliteCode(error);
  const reason =
    code === undefined ? "" : BUSY_CODES.has(code) ? " (busy)" : ` (SQLite code ${code})`;
  return new VectorStoreError("unavailable", `the local vector store could not ${what}${reason}`, {
    cause: error,
  });
}

const encode = (vector: readonly number[]) => new Uint8Array(Float32Array.from(vector).buffer);

/** BLOBs come back as Uint8Array, possibly not 4-byte aligned: copy before viewing as floats. */
function decode(blob: Uint8Array): number[] {
  const bytes = blob.slice();
  return Array.from(new Float32Array(bytes.buffer, 0, bytes.byteLength / 4));
}

/** Rows scanned between cancellation checks. */
const CANCEL_CHECK_EVERY = 1000;
/** Document IDs per `IN (…)` list, well below SQLite's limit on parameters. */
const IN_LIST_SIZE = 500;

export async function openSqliteVectorStore(
  options: SqliteVectorStoreOptions,
): Promise<SqliteVectorStore> {
  await mkdir(path.dirname(options.path), { recursive: true });
  // Imported here, not at the top: only processes that use this store load
  // node:sqlite (which prints an ExperimentalWarning on Node 22 and early 24).
  const { DatabaseSync } = await import("node:sqlite");
  const timeout = options.busyTimeoutMs ?? 5_000;

  let db: DatabaseSync | undefined;
  // Switching a new file to WAL needs a lock that SQLite does not wait for,
  // so two processes opening it at the same moment can see "busy": retry.
  for (let attempt = 0; ; attempt++) {
    try {
      db ??= new DatabaseSync(options.path, { timeout });
      db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
      db.exec("BEGIN IMMEDIATE");
      try {
        const version = (db.prepare("PRAGMA user_version").get() as { user_version: number })
          .user_version;
        if (version !== 0 && version !== SCHEMA_VERSION) {
          throw new VectorStoreError(
            "unavailable",
            `the vector store file has schema version ${version}, this code expects ${SCHEMA_VERSION}`,
          );
        }
        db.exec(SCHEMA);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return new SqliteVectorStore(db);
    } catch (error) {
      const code = sqliteCode(error);
      if (code !== undefined && BUSY_CODES.has(code) && attempt < 50) {
        await sleep(20 + Math.random() * 80);
        continue;
      }
      db?.close();
      throw unavailable(error, "be opened");
    }
  }
}

export class SqliteVectorStore implements VectorStore {
  readonly kind = "sqlite";
  private closed = false;

  constructor(private readonly db: DatabaseSync) {}

  private check(options?: StoreOptions): void {
    if (this.closed) throw new VectorStoreError("closed", "the vector store is closed");
    throwIfCancelled(options?.signal);
  }

  private dimensionsOf(space: string): number | undefined {
    const row = this.db.prepare("SELECT dimensions FROM spaces WHERE space = ?").get(space) as
      { dimensions: number } | undefined;
    return row?.dimensions;
  }

  /** Runs `work` in a write transaction (BEGIN IMMEDIATE takes the write lock up front). */
  private write<T>(what: string, work: () => T): T {
    try {
      this.db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      throw unavailable(error, what);
    }
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw unavailable(error, what);
    }
  }

  upsert(records: readonly VectorRecord[], options?: StoreOptions): Promise<void> {
    return settle(() => {
      this.check(options);
      if (records.length === 0) return;
      this.write("store the vectors", () => {
        // Checked inside the transaction, so another process cannot create
        // the same space with other dimensions in between.
        const checked = checkRecords(records, (space) => this.dimensionsOf(space));
        const addSpace = this.db.prepare(
          "INSERT INTO spaces (space, dimensions) VALUES (?, ?) ON CONFLICT (space) DO NOTHING",
        );
        const put = this.db.prepare(`
          INSERT INTO vectors (chunk_id, space, document_id, user_id, vector, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT (chunk_id, space) DO UPDATE SET
            document_id = excluded.document_id, user_id = excluded.user_id,
            vector = excluded.vector, updated_at = excluded.updated_at`);
        const now = Date.now();
        for (const r of checked) {
          addSpace.run(r.embeddingSpace, r.vector.length);
          put.run(r.chunkId, r.embeddingSpace, r.documentId, r.userId, encode(r.vector), now);
        }
      });
      return;
    });
  }

  search(query: VectorQuery, options?: StoreOptions): Promise<VectorMatch[]> {
    return settle(() => {
      this.check(options);
      const q = checkQuery(query);
      if (q.documentIds?.length === 0) return [];
      try {
        const expected = this.dimensionsOf(q.embeddingSpace);
        if (expected === undefined) return [];
        if (expected !== q.vector.length) {
          throw new VectorStoreError(
            "dimension_mismatch",
            `the query has ${q.vector.length} dimensions; its embedding space has ${expected}`,
          );
        }
        const best = new TopK(q.topK, q.minScore);
        // The user and the space are in the WHERE clause: other users' vectors
        // are never read, let alone scored.
        const base =
          "SELECT chunk_id, document_id, vector FROM vectors WHERE user_id = ? AND space = ?";
        const groups: (readonly string[] | undefined)[] = q.documentIds
          ? chunked([...new Set(q.documentIds)], IN_LIST_SIZE)
          : [undefined];
        let scanned = 0;
        for (const group of groups) {
          const sql = group
            ? `${base} AND document_id IN (${group.map(() => "?").join(", ")})`
            : base;
          const params: SQLInputValue[] = [q.userId, q.embeddingSpace, ...(group ?? [])];
          for (const row of this.db.prepare(sql).iterate(...params)) {
            if (++scanned % CANCEL_CHECK_EVERY === 0) throwIfCancelled(options?.signal);
            const { chunk_id, document_id, vector } = row as {
              chunk_id: string;
              document_id: string;
              vector: Uint8Array;
            };
            best.offer({
              chunkId: chunk_id,
              documentId: document_id,
              score: unitCosine(q.vector, decode(vector)),
            });
          }
        }
        return best.results();
      } catch (error) {
        throw error instanceof VectorStoreError ? error : unavailable(error, "search");
      }
    });
  }

  deleteByDocument(documentId: string, options?: DeleteOptions): Promise<number> {
    return settle(() => {
      this.check(options);
      const keep = options?.keep;
      const deleted = this.write("delete the vectors", () => {
        if (!keep) {
          return Number(
            this.db.prepare("DELETE FROM vectors WHERE document_id = ?").run(documentId).changes,
          );
        }
        // Find what goes in JavaScript, then delete it row by row: clearer than
        // a NOT IN list that could exceed SQLite's parameter limit.
        const kept = new Set(keep.chunkIds);
        const rows = this.db
          .prepare("SELECT chunk_id, space FROM vectors WHERE document_id = ?")
          .all(documentId) as { chunk_id: string; space: string }[];
        const remove = this.db.prepare("DELETE FROM vectors WHERE chunk_id = ? AND space = ?");
        let count = 0;
        for (const row of rows) {
          if (row.space === keep.embeddingSpace && kept.has(row.chunk_id)) continue;
          remove.run(row.chunk_id, row.space);
          count++;
        }
        return count;
      });
      return deleted;
    });
  }

  listByDocument(documentId: string, options?: StoreOptions): Promise<StoredVectorKey[]> {
    return settle(() => {
      this.check(options);
      try {
        const rows = this.db
          .prepare(
            "SELECT chunk_id, space FROM vectors WHERE document_id = ? ORDER BY chunk_id, space",
          )
          .all(documentId) as { chunk_id: string; space: string }[];
        return rows.map((row) => ({
          chunkId: row.chunk_id,
          documentId,
          embeddingSpace: row.space,
        }));
      } catch (error) {
        throw unavailable(error, "list the vectors");
      }
    });
  }

  listDocumentIds(options?: StoreOptions): Promise<string[]> {
    return settle(() => {
      this.check(options);
      try {
        const rows = this.db
          .prepare("SELECT DISTINCT document_id FROM vectors ORDER BY document_id")
          .all() as { document_id: string }[];
        return rows.map((row) => row.document_id);
      } catch (error) {
        throw unavailable(error, "list the documents");
      }
    });
  }

  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
    return Promise.resolve();
  }
}

function chunked<T>(items: readonly T[], size: number): T[][] {
  const groups: T[][] = [];
  for (let i = 0; i < items.length; i += size) groups.push(items.slice(i, i + size));
  return groups;
}
