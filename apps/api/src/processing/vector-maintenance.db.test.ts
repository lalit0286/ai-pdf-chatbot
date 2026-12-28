// The reindex and check commands' logic against the real test database.
import { randomUUID } from "node:crypto";
import { estimateTokens } from "@pdf-chat/ai-core";
import { createDatabaseClient } from "@pdf-chat/database";
import { resetDatabase, resolveTestDatabaseUrl } from "@pdf-chat/database/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MemoryVectorStore } from "../integrations/vector-store/memory-vector-store";
import { EMBED_DOCUMENT_QUEUE, type PgBossJobQueue } from "../jobs/pg-boss-queue";
import { newStorageKey } from "../modules/documents/documents.service";
import { clearJobs, queuedJobs, startTestQueue } from "../test/test-queue";
import { applyCheck, applyReindex, checkVectors, planReindex } from "./vector-maintenance";

const databaseUrl = resolveTestDatabaseUrl(process.env);
const db = createDatabaseClient(databaseUrl);
const SPACE = "space-now";
const OLD_SPACE = "space-before";
let queue: PgBossJobQueue;
let store: MemoryVectorStore;

beforeAll(async () => {
  queue = await startTestQueue(databaseUrl);
});
afterAll(async () => {
  await queue.stop({ graceful: false });
  await db.$disconnect();
});
beforeEach(async () => {
  await resetDatabase(db);
  await clearJobs(db);
  store = new MemoryVectorStore();
});

const TEXT = "a passage of about forty characters long";

/** A document with `chunks` chunks; `vectors` of them stored in `space`. */
async function document({
  status = "READY",
  chunks = 3,
  vectors = chunks,
  space = SPACE,
  recorded = space,
}: {
  status?: "EXTRACTED" | "EMBEDDING" | "READY" | "FAILED" | "PROCESSING";
  chunks?: number;
  vectors?: number;
  space?: string;
  recorded?: string | null;
} = {}) {
  const user = await db.user.create({
    data: { name: "Ann", email: `${randomUUID()}@example.test`, passwordHash: "x" },
  });
  const doc = await db.document.create({
    data: {
      userId: user.id,
      filename: "report.pdf",
      originalFilename: "report.pdf",
      mimeType: "application/pdf",
      fileSize: 1,
      storageKey: newStorageKey(),
      status,
      embeddingSpace: status === "READY" ? recorded : null,
      chunks: {
        create: Array.from({ length: chunks }, (_, i) => ({
          chunkIndex: i,
          pageNumber: 1,
          content: TEXT,
          startOffset: i * 50,
          endOffset: i * 50 + 40,
          length: 40,
        })),
      },
    },
    include: { chunks: { orderBy: { chunkIndex: "asc" } } },
  });
  await store.upsert(
    doc.chunks.slice(0, vectors).map((chunk) => ({
      chunkId: chunk.id,
      documentId: doc.id,
      userId: user.id,
      embeddingSpace: space,
      vector: [1, 0, 0],
    })),
  );
  return doc;
}

describe("reindex", () => {
  it("reports, without changing anything, what would be sent", async () => {
    const complete = await document();
    const partial = await document({ status: "FAILED", chunks: 4, vectors: 1 });
    const oldModel = await document({ space: OLD_SPACE });
    const busy = await document({ status: "EMBEDDING", vectors: 0 });

    const plan = await planReindex({ db, store, embeddingSpace: SPACE });
    const byId = new Map(plan.items.map((item) => [item.documentId, item]));
    expect(byId.get(complete.id)).toMatchObject({ action: "up_to_date", toEmbed: 0 });
    expect(byId.get(partial.id)).toMatchObject({ action: "embed", toEmbed: 3 });
    expect(byId.get(oldModel.id)).toMatchObject({ action: "embed", toEmbed: 3 });
    expect(byId.get(busy.id)).toMatchObject({ action: "busy" });
    expect(plan.totals).toEqual({
      documents: 2,
      chunks: 6,
      estimatedTokens: 6 * estimateTokens(TEXT),
    });
    // A dry run: nothing queued, nothing changed.
    expect(await queuedJobs(db, EMBED_DOCUMENT_QUEUE)).toEqual([]);
    expect((await db.document.findUniqueOrThrow({ where: { id: oldModel.id } })).status).toBe(
      "READY",
    );
  });

  it("counts the provider's formatting in the token estimate", async () => {
    await document({ vectors: 0, status: "EXTRACTED" });
    const plain = await planReindex({ db, store, embeddingSpace: SPACE });
    const prefixed = await planReindex({
      db,
      store,
      embeddingSpace: SPACE,
      formatDocument: (text) => `title: none | text: ${text}`,
    });
    expect(prefixed.totals.estimatedTokens).toBeGreaterThan(plain.totals.estimatedTokens);
  });

  it("with --force counts every chunk, even stored ones", async () => {
    const doc = await document();
    const plan = await planReindex({
      db,
      store,
      embeddingSpace: SPACE,
      documentId: doc.id,
      force: true,
    });
    expect(plan.items).toEqual([expect.objectContaining({ action: "embed", toEmbed: 3 })]);
  });

  it("applies: back to EXTRACTED with an embedding job, in one transaction", async () => {
    const oldModel = await document({ space: OLD_SPACE });
    const plan = await planReindex({ db, store, embeddingSpace: SPACE });
    expect(await applyReindex({ db, store, queue }, plan)).toMatchObject({ queued: 1 });
    expect(await db.document.findUniqueOrThrow({ where: { id: oldModel.id } })).toMatchObject({
      status: "EXTRACTED",
      embeddingAttempts: 0,
    });
    expect((await queuedJobs(db, EMBED_DOCUMENT_QUEUE)).map((job) => job.documentId)).toEqual([
      oldModel.id,
    ]);
    // The old vectors stay until the embedder replaces them.
    expect(await store.listByDocument(oldModel.id)).toHaveLength(3);
  });

  it("with --force deletes the vectors first", async () => {
    const doc = await document();
    const plan = await planReindex({ db, store, embeddingSpace: SPACE, force: true });
    await applyReindex({ db, store, queue }, plan);
    expect(await store.listByDocument(doc.id)).toEqual([]);
  });

  it("leaves a document that became busy meanwhile alone", async () => {
    const doc = await document({ space: OLD_SPACE });
    const plan = await planReindex({ db, store, embeddingSpace: SPACE });
    await db.document.update({ where: { id: doc.id }, data: { status: "EMBEDDING" } });
    expect(await applyReindex({ db, store, queue }, plan)).toMatchObject({ queued: 0, busy: 1 });
    expect(await queuedJobs(db, EMBED_DOCUMENT_QUEUE)).toEqual([]);
  });
});

describe("check", () => {
  it("reports missing, stale and orphaned vectors, and documents needing reindex", async () => {
    const fine = await document();
    const missing = await document({ chunks: 3, vectors: 1 });
    const oldModel = await document({ space: OLD_SPACE, recorded: OLD_SPACE });
    const extracted = await document({ status: "EXTRACTED", vectors: 1 });
    // A stale vector: no such chunk any more.
    await store.upsert([
      {
        chunkId: randomUUID(),
        documentId: fine.id,
        userId: fine.userId,
        embeddingSpace: SPACE,
        vector: [1, 0, 0],
      },
    ]);
    // An orphan: no such document.
    const orphan = randomUUID();
    await store.upsert([
      {
        chunkId: randomUUID(),
        documentId: orphan,
        userId: fine.userId,
        embeddingSpace: SPACE,
        vector: [1, 0, 0],
      },
    ]);

    const report = await checkVectors({ db, store, embeddingSpace: SPACE });
    expect(report.checked).toBe(3);
    expect(report.missingVectors).toEqual([
      expect.objectContaining({ documentId: missing.id, chunks: 3, missing: 2 }),
    ]);
    expect(report.needsReindex.map((doc) => doc.documentId)).toEqual([oldModel.id]);
    expect(report.staleVectors).toEqual([
      expect.objectContaining({ documentId: fine.id, count: 1 }),
    ]);
    expect(report.orphanDocuments).toEqual([orphan]);
    // Still being processed: partial vectors are normal, not reported.
    expect(JSON.stringify(report)).not.toContain(extracted.id);

    expect(await applyCheck(store, report)).toEqual({ orphanVectors: 1, staleVectors: 1 });
    const again = await checkVectors({ db, store, embeddingSpace: SPACE });
    expect(again.staleVectors).toEqual([]);
    expect(again.orphanDocuments).toEqual([]);
    expect(await store.listByDocument(fine.id)).toHaveLength(3);
    // Missing vectors are not "fixed" by deleting: they need a reindex.
    expect(again.missingVectors).toHaveLength(1);
  });

  it("without a configured provider, flags nothing as needing reindex", async () => {
    await document({ space: OLD_SPACE, recorded: OLD_SPACE });
    expect((await checkVectors({ db, store })).needsReindex).toEqual([]);
  });

  it("treats vectors of a READY document in another space than its own as stale", async () => {
    const doc = await document();
    await store.upsert(
      doc.chunks.map((chunk) => ({
        chunkId: chunk.id,
        documentId: doc.id,
        userId: doc.userId,
        embeddingSpace: OLD_SPACE,
        vector: [1, 0],
      })),
    );
    const report = await checkVectors({ db, store, embeddingSpace: SPACE });
    expect(report.staleVectors).toEqual([expect.objectContaining({ count: 3 })]);
    await applyCheck(store, report);
    expect((await store.listByDocument(doc.id)).map((key) => key.embeddingSpace)).toEqual([
      SPACE,
      SPACE,
      SPACE,
    ]);
  });
});
