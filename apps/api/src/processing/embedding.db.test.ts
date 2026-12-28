// The embedding stage against the real test database: the fake embedding
// provider (through the real client, so batching and errors behave as with a
// real one) and the in-memory or SQLite vector store. Success, failure
// halfway, resuming without repeating work, running twice, re-extraction,
// deletion during embedding, the vector store offline, rate limits, and the
// full pipeline through the real queue.
import { mkdtemp, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import {
  characters,
  EmbeddingError,
  VectorStoreError,
  type EmbeddingProvider,
  type VectorStore,
} from "@pdf-chat/ai-core";
import { createDatabaseClient, deleteDocument, saveExtraction } from "@pdf-chat/database";
import { resetDatabase, resolveTestDatabaseUrl } from "@pdf-chat/database/testing";
import { pino } from "pino";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PdfjsExtractor } from "../extraction/pdfjs-extractor";
import { createEmbeddingClient } from "../integrations/embeddings/embedding-client";
import { createFakeTransport } from "../integrations/embeddings/fake";
import type { EmbeddingTransport, TransportRequest } from "../integrations/embeddings/transport";
import { MemoryVectorStore } from "../integrations/vector-store/memory-vector-store";
import { openSqliteVectorStore } from "../integrations/vector-store/sqlite-vector-store";
import type { JobAttempt } from "../jobs/job-queue";
import { EMBED_DOCUMENT_QUEUE, type PgBossJobQueue } from "../jobs/pg-boss-queue";
import { newStorageKey } from "../modules/documents/documents.service";
import { makeTextPdf } from "../test/pdf-fixtures";
import { clearJobs, queuedJobs, startTestQueue } from "../test/test-queue";
import { createTestStorage, type TestStorage } from "../test/test-storage";
import { createDocumentEmbedder, MAX_EMBEDDING_ATTEMPTS } from "./document-embedder";
import { createDocumentProcessor } from "./document-processor";
import { EMBEDDING_FAILURE_MESSAGES } from "./failure-messages";
import { sweepUnfinishedDocuments, RECOVERY_SWEEP } from "./recovery-sweep";
import { createVectorCleanup, removeOrphanedVectors } from "./vector-cleanup";

const databaseUrl = resolveTestDatabaseUrl(process.env);
const db = createDatabaseClient(databaseUrl);
const DIMENSIONS = 256;
const SETTINGS = { batchSize: 2, concurrency: 1, timeoutMs: 5000, maxRetries: 0 };

let logs: string[];
let queue: PgBossJobQueue;
let workers: PgBossJobQueue[];
let t: TestStorage;

beforeAll(async () => {
  queue = await startTestQueue(databaseUrl, "worker");
});
afterAll(async () => {
  await queue.stop({ graceful: false });
  await db.$disconnect();
});
beforeEach(async () => {
  await resetDatabase(db);
  await clearJobs(db);
  logs = [];
  workers = [];
  t = await createTestStorage();
});
afterEach(async () => {
  await Promise.all(workers.map((worker) => worker.stop({ graceful: false })));
  await t.remove();
});

const logger = () => pino({ level: "trace" }, { write: (line: string) => void logs.push(line) });

/**
 * The fake transport with a script: `before` runs ahead of each request (by
 * number, from 1) and may throw to fail it. Records the texts sent.
 */
function scripted(
  before: (call: number, texts: readonly string[]) => void | Promise<void> = () => {},
  { as = "fake", model }: { as?: string; model?: string } = {},
) {
  const fake = {
    ...createFakeTransport({ dimensions: DIMENSIONS }),
    provider: as,
    ...(model && { model }),
  };
  const sent: string[] = [];
  let calls = 0;
  const transport: EmbeddingTransport = {
    ...fake,
    async embed(request: TransportRequest) {
      calls += 1;
      await before(calls, request.texts);
      sent.push(...request.texts);
      return fake.embed(request);
    },
  };
  const provider = createEmbeddingClient(transport, SETTINGS, {
    logger: pino({ level: "silent" }),
    sleep: () => Promise.resolve(),
  });
  return { provider, sent, calls: () => calls };
}

function embedder(provider: EmbeddingProvider, store: VectorStore, groupSize = 2) {
  return createDocumentEmbedder({ db, store, provider, logger: logger(), groupSize });
}

const attempt = (retryCount = 0, retryLimit = 10): JobAttempt => ({
  retryCount,
  retryLimit,
  signal: new AbortController().signal,
});

async function newUser() {
  return db.user.create({
    data: { name: "Ann", email: `${randomUUID()}@example.test`, passwordHash: "not-a-real-hash" },
  });
}

/** Unrelated words, so the fake provider's hashed vectors tell them apart. */
const TOPICS = ["volcanoes", "harbours", "orchids", "telescopes", "glaciers", "violins", "saffron"];

/** An EXTRACTED document with `count` chunks "passage 0 about volcanoes", ... */
async function extractedDocument(count: number, userId?: string): Promise<string> {
  const owner = userId ?? (await newUser()).id;
  const document = await db.document.create({
    data: {
      userId: owner,
      filename: "report.pdf",
      originalFilename: "report.pdf",
      mimeType: "application/pdf",
      fileSize: 100,
      storageKey: newStorageKey(),
      status: "EXTRACTED",
      pageCount: 1,
      chunks: {
        create: Array.from({ length: count }, (_, i) => ({
          chunkIndex: i,
          pageNumber: 1,
          content: `passage ${i} about ${TOPICS[i % TOPICS.length]}`,
          startOffset: i * 10,
          endOffset: i * 10 + 9,
          length: 9,
        })),
      },
    },
  });
  return document.id;
}

const documentRow = (id: string) => db.document.findUniqueOrThrow({ where: { id } });
const chunkIdsOf = async (documentId: string) =>
  (
    await db.documentChunk.findMany({
      where: { documentId },
      orderBy: { chunkIndex: "asc" },
      select: { id: true },
    })
  ).map((chunk) => chunk.id);
const storedIds = async (store: VectorStore, documentId: string) =>
  (await store.listByDocument(documentId)).map((key) => key.chunkId).sort();

async function waitFor(condition: () => Promise<boolean>, what: string, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

// --- success -----------------------------------------------------------------

describe("embedding a document", () => {
  it("embeds every chunk, stores the vectors and only then marks it READY", async () => {
    const store = new MemoryVectorStore();
    const { provider, sent } = scripted();
    const id = await extractedDocument(5);
    await embedder(provider, store)({ documentId: id }, attempt());

    const row = await documentRow(id);
    expect(row).toMatchObject({ status: "READY", embeddingSpace: provider.spaceId });
    expect(row.embeddedAt).toBeInstanceOf(Date);
    expect(await storedIds(store, id)).toEqual((await chunkIdsOf(id)).sort());
    expect(sent).toHaveLength(5);

    // The stored vectors are searchable, by their owner, in this space.
    const query = await provider.embedQuery(`tell me about ${TOPICS[3]}`);
    const results = await store.search({
      userId: row.userId,
      embeddingSpace: provider.spaceId,
      vector: query.vector,
    });
    expect(results[0]?.chunkId).toBe((await chunkIdsOf(id))[3]);
  });

  it("logs ids, counts and timings, never chunk text", async () => {
    const id = await extractedDocument(3);
    await embedder(scripted().provider, new MemoryVectorStore())({ documentId: id }, attempt());
    const done = logs.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(done.find((line) => line.msg === "document embedded")).toMatchObject({
      documentId: id,
      chunks: 3,
      embedded: 3,
      reused: 0,
    });
    expect(logs.join("\n")).not.toContain("passage");
  });

  it("does nothing for a document that is READY, FAILED or deleted", async () => {
    const store = new MemoryVectorStore();
    const { provider, calls } = scripted();
    const id = await extractedDocument(2);
    await embedder(provider, store)({ documentId: id }, attempt());
    expect(calls()).toBe(1);
    // Delivered again (the queue retried a job that had in fact finished):
    await embedder(provider, store)({ documentId: id }, attempt());
    expect(calls()).toBe(1);
    expect((await documentRow(id)).status).toBe("READY");
    await embedder(provider, store)({ documentId: randomUUID() }, attempt());
    expect(calls()).toBe(1);
  });
});

// --- failure and resuming ----------------------------------------------------

describe("a failure halfway", () => {
  it("keeps the vectors stored so far, and the retry sends only the rest", async () => {
    const store = new MemoryVectorStore();
    const failing = scripted((call) => {
      if (call === 2) throw new EmbeddingError("server_error", "503 from the provider");
    });
    const id = await extractedDocument(6);
    await expect(embedder(failing.provider, store)({ documentId: id }, attempt())).rejects.toThrow(
      /temporary embedding failure: embedding\/server_error/,
    );
    // The first group (2 chunks) is stored; the document waits for the retry.
    expect(await storedIds(store, id)).toHaveLength(2);
    expect((await documentRow(id)).status).toBe("EMBEDDING");

    const retry = scripted();
    await embedder(retry.provider, store)({ documentId: id }, attempt(1));
    expect(retry.sent).toHaveLength(4);
    const chunks = await db.documentChunk.findMany({
      where: { documentId: id },
      orderBy: { chunkIndex: "asc" },
    });
    expect(retry.sent).toEqual(chunks.slice(2).map((chunk) => chunk.content));
    expect((await documentRow(id)).status).toBe("READY");
    expect(await storedIds(store, id)).toEqual(chunks.map((chunk) => chunk.id).sort());
  });

  it("fails on the last attempt when it got nowhere, keeping the chunks for a retry", async () => {
    const { provider } = scripted(() => {
      throw new EmbeddingError("rate_limited", "429");
    });
    const id = await extractedDocument(2);
    await embedder(provider, new MemoryVectorStore())({ documentId: id }, attempt(10, 10));
    expect(await documentRow(id)).toMatchObject({
      status: "FAILED",
      processingError: EMBEDDING_FAILURE_MESSAGES.unavailable,
    });
    expect(await chunkIdsOf(id)).toHaveLength(2);
  });

  it("is not failed early by a rate limit while it keeps making progress", async () => {
    // A free tier: one request a run gets through, then 429.
    const store = new MemoryVectorStore();
    const id = await extractedDocument(6);
    for (let run = 0; run < 3; run++) {
      const limited = scripted((call) => {
        if (call > 1) throw new EmbeddingError("rate_limited", "429");
      });
      const job = embedder(limited.provider, store)({ documentId: id }, attempt(10, 10));
      if (run < 2) {
        // Last attempt of a job, but this run stored vectors: stays EMBEDDING,
        // for the recovery sweep to pick up later.
        await expect(job).rejects.toThrow(/rate_limited/);
        expect(await documentRow(id)).toMatchObject({ status: "EMBEDDING", embeddingAttempts: 1 });
      } else {
        await job;
      }
    }
    expect((await documentRow(id)).status).toBe("READY");
    expect(await storedIds(store, id)).toHaveLength(6);
  });

  it.each([
    ["quota_exhausted", EMBEDDING_FAILURE_MESSAGES.quota, 3],
    ["authentication", EMBEDDING_FAILURE_MESSAGES.configuration, 3],
    ["invalid_response", EMBEDDING_FAILURE_MESSAGES.configuration, 3],
    ["input_too_long", EMBEDDING_FAILURE_MESSAGES.inputTooLong, 0],
  ] as const)("marks %s FAILED at once, with a readable message", async (kind, message, chunks) => {
    const { provider } = scripted(() => {
      throw new EmbeddingError(kind, "provider said no");
    });
    const id = await extractedDocument(3);
    await embedder(provider, new MemoryVectorStore())({ documentId: id }, attempt());
    expect(await documentRow(id)).toMatchObject({ status: "FAILED", processingError: message });
    // Too long: the chunks go, so a retry splits the text again.
    expect(await chunkIdsOf(id)).toHaveLength(chunks);
  });

  it("gives up for good after too many runs without progress", async () => {
    const id = await extractedDocument(1);
    await db.document.update({
      where: { id },
      data: { embeddingAttempts: MAX_EMBEDDING_ATTEMPTS },
    });
    const { provider, calls } = scripted();
    await embedder(provider, new MemoryVectorStore())({ documentId: id }, attempt());
    expect(await documentRow(id)).toMatchObject({
      status: "FAILED",
      processingError: EMBEDDING_FAILURE_MESSAGES.gaveUp,
    });
    expect(calls()).toBe(0);
  });
});

describe("the vector store offline", () => {
  /** A store whose writes fail while `down` is true. */
  function flaky(store: VectorStore) {
    const state = { down: true };
    const wrapped: VectorStore = Object.assign(Object.create(store) as VectorStore, {
      upsert: (...args: Parameters<VectorStore["upsert"]>) =>
        state.down
          ? Promise.reject(new VectorStoreError("unavailable", "database is locked"))
          : store.upsert(...args),
    });
    return { store: wrapped, state };
  }

  it("retries, keeps the document EMBEDDING, and finishes once it is back", async () => {
    const memory = new MemoryVectorStore();
    const { store, state } = flaky(memory);
    const id = await extractedDocument(3);
    await expect(
      embedder(scripted().provider, store)({ documentId: id }, attempt()),
    ).rejects.toThrow(/vector-store\/unavailable/);
    expect((await documentRow(id)).status).toBe("EMBEDDING");
    state.down = false;
    await embedder(scripted().provider, store)({ documentId: id }, attempt(1));
    expect((await documentRow(id)).status).toBe("READY");
    expect(await storedIds(memory, id)).toHaveLength(3);
  });

  it("marks the document FAILED once the retries are used up", async () => {
    const { store } = flaky(new MemoryVectorStore());
    const id = await extractedDocument(2);
    await embedder(scripted().provider, store)({ documentId: id }, attempt(10, 10));
    expect((await documentRow(id)).status).toBe("FAILED");
  });
});

// --- idempotence and consistency ----------------------------------------------

describe("keeping the two stores consistent", () => {
  it("leaves no old vectors when the chunks are made again", async () => {
    const store = new MemoryVectorStore();
    const id = await extractedDocument(4);
    await embedder(scripted().provider, store)({ documentId: id }, attempt());
    const before = await storedIds(store, id);

    // Extracted again (a retry after input_too_long, say): new chunks, new IDs.
    await db.document.update({ where: { id }, data: { status: "PROCESSING" } });
    await saveExtraction(db, id, {
      pageCount: 1,
      chunkingSettings: { size: 100 },
      chunks: [0, 1].map((i) => ({
        chunkIndex: i,
        pageNumber: 1,
        content: `new passage ${i}`,
        startOffset: i * 20,
        endOffset: i * 20 + 15,
        length: 15,
        overlap: 0,
      })),
    });
    expect(await documentRow(id)).toMatchObject({ status: "EXTRACTED", embeddingSpace: null });
    await embedder(scripted().provider, store)({ documentId: id }, attempt());

    const after = await storedIds(store, id);
    expect(after).toEqual((await chunkIdsOf(id)).sort());
    expect(after).toHaveLength(2);
    expect(after.some((chunkId) => before.includes(chunkId))).toBe(false);
  });

  it("replaces vectors from another embedding space (a reindex after a model change)", async () => {
    const store = new MemoryVectorStore();
    const id = await extractedDocument(2);
    const row = await documentRow(id);
    const chunkIds = await chunkIdsOf(id);
    await store.upsert(
      chunkIds.map((chunkId) => ({
        chunkId,
        documentId: id,
        userId: row.userId,
        embeddingSpace: "old-model-space",
        vector: [1, 0, 0],
      })),
    );
    const { provider } = scripted();
    await embedder(provider, store)({ documentId: id }, attempt());
    const keys = await store.listByDocument(id);
    expect(keys.map((key) => key.embeddingSpace)).toEqual([provider.spaceId, provider.spaceId]);
    expect((await documentRow(id)).embeddingSpace).toBe(provider.spaceId);
  });

  it("leaves no vectors when the document is deleted during embedding", async () => {
    const store = new MemoryVectorStore();
    const id = await extractedDocument(6);
    const owner = (await documentRow(id)).userId;
    // The user deletes it while the first batch is at the provider.
    const { provider, calls } = scripted(async (call) => {
      if (call === 1) await deleteDocument(db, owner, id);
    });
    await embedder(provider, store)({ documentId: id }, attempt());
    expect(calls()).toBe(1);
    expect(await store.listByDocument(id)).toEqual([]);
    expect(logs.join("\n")).toMatch(/embedding stopped/);
  });

  it("removes what it stored when the delete lands just before READY", async () => {
    const store = new MemoryVectorStore();
    const id = await extractedDocument(2);
    const owner = (await documentRow(id)).userId;
    // One group only: the delete comes after the last step, before finishing.
    const original = store.listByDocument.bind(store);
    let listed = 0;
    store.listByDocument = async (...args) => {
      listed += 1;
      if (listed === 2) await deleteDocument(db, owner, id);
      return original(...args);
    };
    await embedder(scripted().provider, store, 10)({ documentId: id }, attempt());
    expect(await original(id)).toEqual([]);
  });

  it("removes a deleted document's vectors through the cleanup job, and the orphan sweep catches the rest", async () => {
    const store = new MemoryVectorStore();
    const kept = await extractedDocument(2);
    const deleted = await extractedDocument(3);
    await embedder(scripted().provider, store)({ documentId: kept }, attempt());
    await embedder(scripted().provider, store)({ documentId: deleted }, attempt());
    const owner = (await documentRow(deleted)).userId;
    await deleteDocument(db, owner, deleted);

    const cleanup = createVectorCleanup({ store, logger: logger() });
    await cleanup({ documentId: deleted }, attempt());
    expect(await store.listByDocument(deleted)).toEqual([]);

    // Vectors whose document vanished some other way: the sweep finds them.
    await store.upsert([
      { chunkId: "c", documentId: randomUUID(), userId: owner, embeddingSpace: "s", vector: [1] },
    ]);
    expect(await removeOrphanedVectors(db, store)).toEqual({ documents: 1, vectors: 1 });
    expect(await store.listDocumentIds()).toEqual([kept]);
  });

  it("retries the cleanup while the vector store is down", async () => {
    const store = new MemoryVectorStore();
    const down: VectorStore = Object.assign(Object.create(store) as VectorStore, {
      deleteByDocument: () => Promise.reject(new VectorStoreError("unavailable", "offline")),
    });
    const cleanup = createVectorCleanup({ store: down, logger: logger() });
    await expect(cleanup({ documentId: randomUUID() }, attempt())).rejects.toThrow(
      /cleanup failed/,
    );
  });
});

// --- recovery ----------------------------------------------------------------

describe("the recovery sweep", () => {
  it("queues EXTRACTED documents left from earlier phases, and stuck EMBEDDING ones, only for a worker that can embed", async () => {
    const old = await extractedDocument(1);
    const stuck = await extractedDocument(1);
    const recent = await extractedDocument(1);
    const hourAgo = new Date(Date.now() - 3_600_000);
    await db.$executeRaw`UPDATE documents SET updated_at = ${hourAgo} WHERE id = ${old}::uuid`;
    await db.document.update({
      where: { id: stuck },
      data: { status: "EMBEDDING", embeddingStartedAt: hourAgo },
    });

    expect(await sweepUnfinishedDocuments(db, queue)).toBe(0);
    expect(
      await sweepUnfinishedDocuments(db, queue, RECOVERY_SWEEP, new Date(), { embed: true }),
    ).toBe(2);
    const jobs = await queuedJobs(db, EMBED_DOCUMENT_QUEUE);
    expect(jobs.map((job) => job.documentId).sort()).toEqual([old, stuck].sort());
    expect(jobs.map((job) => job.documentId)).not.toContain(recent);
  });
});

// --- the whole pipeline -------------------------------------------------------

describe("with Ollama on this computer", () => {
  const OLLAMA = { as: "ollama", model: "qwen3-embedding:0.6b" };

  it("fails with the exact pull command when the model is not downloaded", async () => {
    const { provider } = scripted(() => {
      throw new EmbeddingError("model_not_found", "no such model");
    }, OLLAMA);
    const id = await extractedDocument(2);
    await embedder(provider, new MemoryVectorStore())({ documentId: id }, attempt());
    expect(await documentRow(id)).toMatchObject({
      status: "FAILED",
      processingError: expect.stringContaining('"ollama pull qwen3-embedding:0.6b"') as unknown,
    });
    expect(await chunkIdsOf(id)).toHaveLength(2);
  });

  it("waits and retries while Ollama is not running, then says to start it", async () => {
    const down = () => {
      throw new EmbeddingError("network", "Ollama is not running at localhost:11434");
    };
    const id = await extractedDocument(2);
    await expect(
      embedder(scripted(down, OLLAMA).provider, new MemoryVectorStore())(
        { documentId: id },
        attempt(),
      ),
    ).rejects.toThrow(/embedding\/network/);
    expect((await documentRow(id)).status).toBe("EMBEDDING");
    await embedder(scripted(down, OLLAMA).provider, new MemoryVectorStore())(
      { documentId: id },
      attempt(10, 10),
    );
    expect(await documentRow(id)).toMatchObject({
      status: "FAILED",
      processingError: EMBEDDING_FAILURE_MESSAGES.ollamaUnavailable,
    });
  });

  it("re-embeds documents that were embedded with another model, automatically", async () => {
    const store = new MemoryVectorStore();
    const before = scripted(undefined, { as: "openai-compatible", model: "other-model" });
    const id = await extractedDocument(3);
    await embedder(before.provider, store)({ documentId: id }, attempt());
    expect((await documentRow(id)).embeddingSpace).toBe(before.provider.spaceId);

    // The configured model changes: the sweep sends the document back.
    const now = scripted(undefined, OLLAMA);
    expect(now.provider.spaceId).not.toBe(before.provider.spaceId);
    const queued = await sweepUnfinishedDocuments(db, queue, RECOVERY_SWEEP, new Date(), {
      embed: true,
      embeddingSpace: now.provider.spaceId,
    });
    expect(queued).toBe(1);
    expect((await documentRow(id)).status).toBe("EXTRACTED");
    expect((await queuedJobs(db, EMBED_DOCUMENT_QUEUE)).map((job) => job.documentId)).toEqual([id]);

    await embedder(now.provider, store)({ documentId: id }, attempt());
    expect(await documentRow(id)).toMatchObject({
      status: "READY",
      embeddingSpace: now.provider.spaceId,
    });
    // Every chunk re-embedded with the new model; the old vectors are gone.
    expect(now.sent).toHaveLength(3);
    expect((await store.listByDocument(id)).map((key) => key.embeddingSpace)).toEqual(
      Array(3).fill(now.provider.spaceId),
    );
    // Nothing more to do on the next sweep.
    await clearJobs(db);
    expect(
      await sweepUnfinishedDocuments(db, queue, RECOVERY_SWEEP, new Date(), {
        embed: true,
        embeddingSpace: now.provider.spaceId,
      }),
    ).toBe(0);
  });
});

describe("the pipeline through the real queue", () => {
  it("takes an upload to READY, with the SQLite store, and a delete removes the vectors", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pipeline-"));
    const store = await openSqliteVectorStore({ path: path.join(dir, "vectors.sqlite") });
    try {
      const { provider } = scripted();
      const worker = await startTestQueue(databaseUrl, "worker");
      workers.push(worker);
      await worker.workProcessing(
        createDocumentProcessor({
          db,
          storage: t.storage,
          extractor: new PdfjsExtractor({ memoryLimitMb: 512 }),
          logger: logger(),
          limits: { maxPages: 20, timeoutMs: 20_000, maxTextChars: 1_000_000 },
          chunking: { size: 200, overlap: 40, length: characters },
          queue: worker,
        }),
        { concurrency: 1 },
      );
      await worker.workEmbedding(embedder(provider, store, 64), { concurrency: 1 });
      await worker.workVectorCleanup(createVectorCleanup({ store, logger: logger() }), {
        concurrency: 1,
      });

      const user = await newUser();
      const storageKey = newStorageKey();
      const pdf = makeTextPdf(2);
      await t.storage.save(storageKey, Readable.from([pdf]));
      const document = await db.document.create({
        data: {
          userId: user.id,
          filename: "report.pdf",
          originalFilename: "report.pdf",
          mimeType: "application/pdf",
          fileSize: pdf.length,
          storageKey,
        },
      });
      await queue.enqueueProcessing(document.id);
      await waitFor(async () => (await documentRow(document.id)).status === "READY", "READY");
      const chunkIds = await chunkIdsOf(document.id);
      expect(chunkIds.length).toBeGreaterThan(0);
      expect(await storedIds(store, document.id)).toEqual([...chunkIds].sort());

      await db.$transaction(async (tx) => {
        await tx.document.delete({ where: { id: document.id } });
        await queue.enqueueVectorCleanup(document.id, tx);
      });
      await waitFor(
        async () => (await store.listByDocument(document.id)).length === 0,
        "vectors removed",
      );
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
