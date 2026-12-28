import { randomUUID } from "node:crypto";
import {
  EmbeddingError,
  VectorStoreError,
  type EmbeddingProvider,
  type VectorStore,
} from "@pdf-chat/ai-core";
import { createDatabaseClient } from "@pdf-chat/database";
import { resetDatabase, resolveTestDatabaseUrl } from "@pdf-chat/database/testing";
import { searchResponseSchema, type SearchResponse } from "@pdf-chat/shared";
import type { Express } from "express";
import { pino } from "pino";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { loadEnv } from "../../config/env";
import { createEmbeddingClient } from "../../integrations/embeddings/embedding-client";
import { createFakeTransport } from "../../integrations/embeddings/fake";
import type { EmbeddingTransport } from "../../integrations/embeddings/transport";
import { MemoryVectorStore } from "../../integrations/vector-store/memory-vector-store";
import type { JobEnqueuer } from "../../jobs/job-queue";
import { createDocumentEmbedder } from "../../processing/document-embedder";
import type { FileStorage } from "../../storage/file-storage";
import { BASE_TEST_ENV } from "../../test/test-env";
import { createAccessTokens } from "../auth/access-tokens";
import { newStorageKey } from "../documents/documents.service";
import { modelMissingMessage, SEARCH_MESSAGES } from "./search.service";

const databaseUrl = resolveTestDatabaseUrl(process.env);
const db = createDatabaseClient(databaseUrl);
const DIMENSIONS = 256;
const SETTINGS = { batchSize: 8, concurrency: 1, timeoutMs: 5000, maxRetries: 0 };

afterAll(async () => {
  await db.$disconnect();
});

let logs: string[];
let store: MemoryVectorStore;
beforeEach(async () => {
  await resetDatabase(db);
  logs = [];
  store = new MemoryVectorStore();
});

/** The fake transport (words hashed into the vector), optionally failing every request. */
function fakeProvider(
  options: { as?: string; model?: string; fail?: EmbeddingError } = {},
): EmbeddingProvider {
  const fake = createFakeTransport({ dimensions: DIMENSIONS });
  const transport: EmbeddingTransport = {
    ...fake,
    provider: options.as ?? "fake",
    ...(options.model && { model: options.model }),
    embed: (req) => (options.fail ? Promise.reject(options.fail) : fake.embed(req)),
  };
  return createEmbeddingClient(transport, SETTINGS, {
    logger: pino({ level: "silent" }),
    sleep: () => Promise.resolve(),
  });
}

const provider = fakeProvider();

// The API never touches these here.
const unusedStorage = {} as FileStorage;
const unusedQueue = {} as JobEnqueuer;

function buildApp(
  overrides: Record<string, string> = {},
  retrieval: { provider: EmbeddingProvider | undefined; store: VectorStore } | null = {
    provider,
    store,
  },
): Express {
  const env = loadEnv({
    ...BASE_TEST_ENV,
    DATABASE_URL: databaseUrl,
    RATE_LIMIT_MAX: "10000",
    // Settings come from the configured provider: the same fake the tests embed with.
    EMBEDDING_PROVIDER: "fake",
    EMBEDDING_DIMENSIONS: String(DIMENSIONS),
    RETRIEVAL_MIN_SCORE: "0.2",
    ...overrides,
  });
  return createApp({
    env,
    logger: pino({ level: "trace" }, { write: (line: string) => void logs.push(line) }),
    db,
    storage: unusedStorage,
    queue: unusedQueue,
    embeddingSpace: provider.spaceId,
    ...(retrieval && { retrieval }),
  });
}

const tokens = createAccessTokens(loadEnv({ ...BASE_TEST_ENV, DATABASE_URL: databaseUrl }));

interface TestUser {
  id: string;
  auth: string;
}

async function newUser(): Promise<TestUser> {
  const user = await db.user.create({
    data: { name: "Ann", email: `${randomUUID()}@example.test`, passwordHash: "not-a-real-hash" },
  });
  return { id: user.id, auth: `Bearer ${(await tokens.issue(user.id)).token}` };
}

/** One page of a document, cut into chunks at [start, end) offsets, as the chunker records them. */
interface PageSpec {
  text: string;
  chunks: [number, number][];
}

/** Sentences of unrelated words, so the fake provider's vectors tell them apart. */
const PAGE_ONE = "Volcanoes erupt molten lava. Lava flows downhill and cools into basalt rock.";
const PAGE_TWO = "Orchids bloom in humid greenhouses. Saffron comes from crocus flowers.";

/** An EXTRACTED document with these pages' chunks, then embedded for real: READY. */
async function readyDocument(
  user: TestUser,
  pages: PageSpec[] = [
    {
      text: PAGE_ONE,
      chunks: [
        [0, 47],
        [29, PAGE_ONE.length],
      ],
    },
    { text: PAGE_TWO, chunks: [[0, PAGE_TWO.length]] },
  ],
  filename = "notes.pdf",
): Promise<string> {
  let index = 0;
  const document = await db.document.create({
    data: {
      userId: user.id,
      filename,
      originalFilename: filename,
      mimeType: "application/pdf",
      fileSize: 100,
      storageKey: newStorageKey(),
      status: "EXTRACTED",
      pageCount: pages.length,
      chunks: {
        create: pages.flatMap((page, p) =>
          page.chunks.map(([start, end]) => ({
            chunkIndex: index++,
            pageNumber: p + 1,
            content: page.text.slice(start, end),
            startOffset: start,
            endOffset: end,
            length: end - start,
          })),
        ),
      },
    },
  });
  const embed = createDocumentEmbedder({
    db,
    store,
    provider,
    logger: pino({ level: "silent" }),
    groupSize: 8,
  });
  await embed(
    { documentId: document.id },
    { retryCount: 0, retryLimit: 1, signal: new AbortController().signal },
  );
  const row = await db.document.findUniqueOrThrow({ where: { id: document.id } });
  expect(row.status).toBe("READY");
  return document.id;
}

function search(app: Express, user: TestUser, body: unknown) {
  return request(app)
    .post("/api/search")
    .set("Authorization", user.auth)
    .send(body as object);
}

function parsed(res: request.Response): SearchResponse {
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return searchResponseSchema.parse(res.body);
}

const errorOf = (res: request.Response) =>
  (res.body as { error: { code: string; message: string } }).error;

// --- finding passages ----------------------------------------------------------

describe("POST /api/search", () => {
  it("finds the closest passage, joining overlapping chunks into the page's exact text", async () => {
    const user = await newUser();
    const id = await readyDocument(user);
    const body = parsed(
      await search(buildApp(), user, { question: "volcanoes lava flows downhill" }),
    );

    expect(body.status).toBe("ok");
    expect(body.searchedDocuments).toBe(1);
    expect(body.minScore).toBe(0.2);
    const [best] = body.passages;
    expect(best).toMatchObject({
      documentId: id,
      filename: "notes.pdf",
      pageNumber: 1,
      firstChunkIndex: 0,
      lastChunkIndex: 1,
      text: PAGE_ONE,
    });
    expect(best?.chunkIds).toHaveLength(2);
    expect(best?.score).toBeGreaterThan(0.2);
    expect(body.bestScore).toBe(best?.score);
    // Unrelated words: below the minimum, so not returned.
    expect(body.passages.some((passage) => passage.pageNumber === 2)).toBe(false);
  });

  it("never returns another user's passages, even with the same text", async () => {
    const ann = await newUser();
    const bob = await newUser();
    await readyDocument(bob, undefined, "bobs.pdf");
    const annDoc = await readyDocument(ann, undefined, "anns.pdf");
    const body = parsed(await search(buildApp(), ann, { question: "lava basalt rock" }));
    expect(body.searchedDocuments).toBe(1);
    expect(body.passages.length).toBeGreaterThan(0);
    expect(body.passages.every((passage) => passage.documentId === annDoc)).toBe(true);
  });

  it("searches only the documents asked for", async () => {
    const user = await newUser();
    const first = await readyDocument(user, undefined, "first.pdf");
    const second = await readyDocument(user, undefined, "second.pdf");
    const body = parsed(
      await search(buildApp(), user, { question: "lava", documentIds: [second] }),
    );
    expect(body.searchedDocuments).toBe(1);
    expect(new Set(body.passages.map((passage) => passage.documentId))).toEqual(new Set([second]));
    expect(body.passages.some((passage) => passage.documentId === first)).toBe(false);
  });

  it("answers 404 for a document that is missing or someone else's, without searching", async () => {
    const ann = await newUser();
    const bob = await newUser();
    const bobs = await readyDocument(bob);
    for (const documentIds of [[bobs], [randomUUID()]]) {
      const res = await search(buildApp(), ann, { question: "lava", documentIds });
      expect(res.status).toBe(404);
      expect(errorOf(res).message).toBe(SEARCH_MESSAGES.unknownDocuments);
    }
  });

  it("says nothing relevant was found, with the best score, when every match is below the minimum", async () => {
    const user = await newUser();
    await readyDocument(user);
    const body = parsed(
      await search(buildApp(), user, { question: "telescopes and violins in harbours" }),
    );
    expect(body.status).toBe("no_relevant_matches");
    expect(body.passages).toEqual([]);
    expect(body.bestScore).not.toBeNull();
    expect(body.bestScore).toBeLessThan(0.2);
  });

  it("returns every top match when no minimum score is known", async () => {
    const user = await newUser();
    await readyDocument(user);
    const app = buildApp({ RETRIEVAL_MIN_SCORE: "" });
    const body = parsed(await search(app, user, { question: "telescopes" }));
    expect(body.minScore).toBeNull();
    expect(body.status).toBe("ok");
    expect(body.passages.length).toBe(2);
  });

  it("honours topK and the token budget", async () => {
    const user = await newUser();
    await readyDocument(user);
    const app = buildApp({ RETRIEVAL_MIN_SCORE: "", RETRIEVAL_MAX_CONTEXT_TOKENS: "100" });
    const one = parsed(await search(app, user, { question: "lava", topK: 1 }));
    expect(one.passages).toHaveLength(1);
    expect(one.passages[0]?.lastChunkIndex).toBeLessThanOrEqual(1);
  });

  it("lists documents it could not search, and searches nothing when none is ready", async () => {
    const user = await newUser();
    const make = (filename: string, status: "PROCESSING" | "FAILED" | "READY", space?: string) =>
      db.document.create({
        data: {
          userId: user.id,
          filename,
          originalFilename: filename,
          mimeType: "application/pdf",
          fileSize: 1,
          storageKey: newStorageKey(),
          status,
          ...(space && { embeddingSpace: space, embeddedAt: new Date() }),
        },
      });
    await make("busy.pdf", "PROCESSING");
    await make("broken.pdf", "FAILED");
    await make("old-model.pdf", "READY", "embedding-space/v1/another-model");
    const body = parsed(await search(buildApp(), user, { question: "lava" }));
    expect(body.status).toBe("no_documents");
    expect(body.searchedDocuments).toBe(0);
    expect(body.bestScore).toBeNull();
    expect(
      Object.fromEntries(body.notSearched.map((document) => [document.filename, document.reason])),
    ).toEqual({
      "busy.pdf": "processing",
      "broken.pdf": "failed",
      "old-model.pdf": "needs_reindex",
    });
  });

  it("validates the question", async () => {
    const user = await newUser();
    for (const body of [
      {},
      { question: "   " },
      { question: "x".repeat(1001) },
      { question: "q", topK: 50 },
    ]) {
      const res = await search(buildApp(), user, body);
      expect(res.status).toBe(400);
      expect(errorOf(res).code).toBe("VALIDATION_ERROR");
    }
  });

  it("needs a signed-in user and is never cached", async () => {
    const res = await request(buildApp()).post("/api/search").send({ question: "lava" });
    expect(res.status).toBe(401);
    const user = await newUser();
    const ok = await search(buildApp(), user, { question: "lava" });
    expect(ok.headers["cache-control"]).toBe("private, no-store");
  });

  it("never logs the question", async () => {
    const user = await newUser();
    await readyDocument(user);
    await search(buildApp(), user, { question: "secret lava question" });
    const searchLog = logs.find((line) => line.includes('"msg":"search"'));
    expect(searchLog).toBeDefined();
    expect(logs.join("\n")).not.toContain("secret lava question");
  });

  it("limits searches per user", async () => {
    const user = await newUser();
    const app = buildApp({ SEARCH_RATE_LIMIT_MAX: "2" });
    await search(app, user, { question: "lava" });
    await search(app, user, { question: "lava" });
    const res = await search(app, user, { question: "lava" });
    expect(res.status).toBe(429);
    expect(errorOf(res).code).toBe("RATE_LIMITED");
    // Another user has their own budget.
    expect((await search(app, await newUser(), { question: "lava" })).status).toBe(200);
  });
});

// --- when something is down ----------------------------------------------------

describe("POST /api/search failures", () => {
  async function failingWith(fail: EmbeddingError, as = "ollama") {
    const user = await newUser();
    await readyDocument(user);
    const failing = fakeProvider({ as, fail });
    // Every request fails; the space is the documents' (the plain fake's), so they are searched.
    const app = buildApp(
      {},
      {
        provider: {
          info: failing.info,
          spaceId: provider.spaceId,
          embedQuery: (text, options) => failing.embedQuery(text, options),
          embedDocuments: (texts, options) => failing.embedDocuments(texts, options),
        },
        store,
      },
    );
    return search(app, user, { question: "lava" });
  }

  it("says to start Ollama when it is not running", async () => {
    const res = await failingWith(new EmbeddingError("network", "connection refused"));
    expect(res.status).toBe(503);
    expect(errorOf(res)).toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      message: SEARCH_MESSAGES.ollamaDown,
    });
  });

  it("gives the exact ollama pull command when the model is missing", async () => {
    const res = await failingWith(new EmbeddingError("model_not_found", "no such model"));
    expect(res.status).toBe(503);
    expect(errorOf(res).message).toBe(modelMissingMessage(provider.info.model));
  });

  it("asks for a shorter question when it is too long for the model", async () => {
    const res = await failingWith(new EmbeddingError("input_too_long", "too long"));
    expect(res.status).toBe(400);
    expect(errorOf(res).message).toBe(SEARCH_MESSAGES.tooLong);
  });

  it("hides configuration problems behind a generic message and logs them", async () => {
    const res = await failingWith(new EmbeddingError("authentication", "bad key"), "gemini");
    expect(res.status).toBe(503);
    expect(errorOf(res).message).toBe(SEARCH_MESSAGES.misconfigured);
    expect(
      logs.some((line) => line.includes('"level":50') && line.includes("authentication")),
    ).toBe(true);
  });

  it("answers 503 when the vector store is busy", async () => {
    const user = await newUser();
    await readyDocument(user);
    const busy = {
      ...store,
      kind: "memory",
      search: () => Promise.reject(new VectorStoreError("unavailable", "database is locked")),
    } as unknown as VectorStore;
    const res = await search(buildApp({}, { provider, store: busy }), user, { question: "lava" });
    expect(res.status).toBe(503);
    expect(errorOf(res).message).toBe(SEARCH_MESSAGES.storeBusy);
  });

  it("answers 503 when embedding is off", async () => {
    const user = await newUser();
    for (const retrieval of [null, { provider: undefined, store }]) {
      const res = await search(buildApp({}, retrieval), user, { question: "lava" });
      expect(res.status).toBe(503);
      expect(errorOf(res).message).toBe(SEARCH_MESSAGES.off);
    }
  });
});
