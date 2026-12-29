import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import {
  LLMError,
  NOT_FOUND_ANSWER,
  type ChatMessage,
  type GenerateOptions,
  type GenerationEvent,
  type LLMProvider,
} from "@pdf-chat/ai-core";
import { createDatabaseClient } from "@pdf-chat/database";
import { resetDatabase, resolveTestDatabaseUrl } from "@pdf-chat/database/testing";
import {
  answerDoneEventSchema,
  answerErrorEventSchema,
  answerSourcesEventSchema,
  type AnswerDoneEvent,
  type AnswerErrorEvent,
  type AnswerSourcesEvent,
} from "@pdf-chat/shared";
import type { Express } from "express";
import { pino } from "pino";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { loadEnv } from "../../config/env";
import { createEmbeddingClient } from "../../integrations/embeddings/embedding-client";
import { createFakeTransport } from "../../integrations/embeddings/fake";
import { createFakeLLM } from "../../integrations/llm/fake-llm";
import { MemoryVectorStore } from "../../integrations/vector-store/memory-vector-store";
import type { JobEnqueuer } from "../../jobs/job-queue";
import { createDocumentEmbedder } from "../../processing/document-embedder";
import type { FileStorage } from "../../storage/file-storage";
import { BASE_TEST_ENV } from "../../test/test-env";
import { createAccessTokens } from "../auth/access-tokens";
import { newStorageKey } from "../documents/documents.service";
import { ANSWER_MESSAGES } from "./answer.service";

const databaseUrl = resolveTestDatabaseUrl(process.env);
const db = createDatabaseClient(databaseUrl);
const DIMENSIONS = 256;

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

const provider = createEmbeddingClient(
  createFakeTransport({ dimensions: DIMENSIONS }),
  { batchSize: 8, concurrency: 1, timeoutMs: 5000, maxRetries: 0 },
  { logger: pino({ level: "silent" }), sleep: () => Promise.resolve() },
);

/** Wraps a model to record each call: the messages it was given and its signal. */
function spy(inner: LLMProvider) {
  const calls: { messages: readonly ChatMessage[]; options: GenerateOptions }[] = [];
  const llm: LLMProvider = {
    info: inner.info,
    generate: (messages, options) => {
      calls.push({ messages, options });
      return inner.generate(messages, options);
    },
  };
  return { llm, calls };
}

/** A model that writes some text, then fails with this error. */
function failingLLM(error: LLMError, before = ["The tenant "]): LLMProvider {
  return {
    info: {
      provider: "ollama",
      endpoint: "localhost:11434",
      model: "qwen3:4b",
      contextLength: 8192,
    },
    // eslint-disable-next-line @typescript-eslint/require-await
    async *generate(): AsyncGenerator<GenerationEvent> {
      for (const text of before) yield { type: "text", text };
      throw error;
    },
  };
}

function buildApp(llm: LLMProvider | undefined, overrides: Record<string, string> = {}): Express {
  const env = loadEnv({
    ...BASE_TEST_ENV,
    DATABASE_URL: databaseUrl,
    RATE_LIMIT_MAX: "10000",
    EMBEDDING_PROVIDER: "fake",
    EMBEDDING_DIMENSIONS: String(DIMENSIONS),
    RETRIEVAL_MIN_SCORE: "0.2",
    LLM_PROVIDER: "fake",
    ANSWER_RATE_LIMIT_MAX: "1000",
    ...overrides,
  });
  return createApp({
    env,
    logger: pino({ level: "trace" }, { write: (line: string) => void logs.push(line) }),
    db,
    storage: {} as FileStorage,
    queue: {} as JobEnqueuer,
    embeddingSpace: provider.spaceId,
    retrieval: { provider, store },
    llm,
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

const PET_PAGE = "Volcanoes erupt molten lava. Lava flows downhill and cools into basalt rock.";
const PLANT_PAGE = "Orchids bloom in humid greenhouses. Saffron comes from crocus flowers.";

/** A READY document: one chunk per page, embedded with the fake provider. */
async function readyDocument(user: TestUser, pages = [PET_PAGE, PLANT_PAGE]): Promise<string> {
  const document = await db.document.create({
    data: {
      userId: user.id,
      filename: "notes.pdf",
      originalFilename: "notes.pdf",
      mimeType: "application/pdf",
      fileSize: 100,
      storageKey: newStorageKey(),
      status: "EXTRACTED",
      pageCount: pages.length,
      chunks: {
        create: pages.map((text, i) => ({
          chunkIndex: i,
          pageNumber: i + 1,
          content: text,
          startOffset: 0,
          endOffset: text.length,
          length: text.length,
        })),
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
  return document.id;
}

interface SseEvent {
  event: string;
  data: unknown;
}

/** The response's events, in order. Comments (heartbeats) are dropped. */
function eventsOf(text: string): SseEvent[] {
  return text
    .split("\n\n")
    .filter((block) => block.trim() && !block.startsWith(":"))
    .map((block) => {
      const lines = block.split("\n");
      const field = (name: string) =>
        lines
          .filter((l) => l.startsWith(`${name}: `))
          .map((l) => l.slice(name.length + 2))
          .join("\n");
      return { event: field("event"), data: JSON.parse(field("data")) as unknown };
    });
}

function ask(app: Express, user: TestUser | undefined, body: unknown) {
  const req = request(app).post("/api/answer");
  if (user) req.set("Authorization", user.auth);
  return req
    .send(body as object)
    .buffer(true)
    .parse((res, done) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => done(null, text));
    });
}

interface Streamed {
  events: SseEvent[];
  sources: AnswerSourcesEvent;
  text: string;
  done: AnswerDoneEvent | undefined;
  error: AnswerErrorEvent | undefined;
}

function streamed(res: request.Response): Streamed {
  expect(res.status).toBe(200);
  expect(res.headers["content-type"]).toBe("text/event-stream; charset=utf-8");
  const events = eventsOf(res.body as string);
  expect(events[0]?.event).toBe("sources");
  const of = (name: string) => events.find((e) => e.event === name)?.data;
  return {
    events,
    sources: answerSourcesEventSchema.parse(of("sources")),
    text: events
      .filter((e) => e.event === "delta")
      .map((e) => (e.data as { text: string }).text)
      .join(""),
    done: of("done") === undefined ? undefined : answerDoneEventSchema.parse(of("done")),
    error: of("error") === undefined ? undefined : answerErrorEventSchema.parse(of("error")),
  };
}

const errorOf = (res: request.Response) =>
  (JSON.parse(res.body as string) as { error: { code: string; message: string } }).error;

describe("POST /api/answer", () => {
  it("streams the sources, then the answer as it is written, then how it ended", async () => {
    const user = await newUser();
    await readyDocument(user);
    const { llm, calls } = spy(createFakeLLM());
    const res = await ask(buildApp(llm), user, { question: "where do lava flows go downhill" });
    const out = streamed(res);

    expect(out.events.map((e) => e.event)).toEqual([
      "sources",
      "thinking",
      ...Array<string>(out.events.length - 3).fill("delta"),
      "done",
    ]);
    expect(out.sources.status).toBe("ok");
    expect(out.sources.passages[0]?.text).toBe(PET_PAGE);
    expect(out.text).toBe("Volcanoes erupt molten lava. [1]");
    expect(out.done).toMatchObject({
      outcome: "answered",
      citations: [1],
      invalidCitations: [],
      model: "fake-llm",
    });
    expect(out.done?.timings.totalMs).toBeGreaterThanOrEqual(out.done?.timings.retrievalMs ?? 0);
    expect(res.headers["cache-control"]).toBe("private, no-store");

    // The model was given the retrieved passages, numbered, and the question.
    expect(calls).toHaveLength(1);
    const prompt = calls[0]?.messages.at(-1)?.content ?? "";
    expect(prompt).toContain('<passage number="1" source="notes.pdf, page 1">');
    expect(prompt).toContain("Question: where do lava flows go downhill");
  });

  it('answers "not found" itself, without the model, when nothing relevant is found', async () => {
    const user = await newUser();
    await readyDocument(user);
    const { llm, calls } = spy(createFakeLLM());
    const out = streamed(
      await ask(buildApp(llm), user, { question: "quarterly semiconductor tariffs" }),
    );
    expect(out.sources.status).toBe("no_relevant_matches");
    expect(out.text).toBe(NOT_FOUND_ANSWER);
    expect(out.done).toMatchObject({ outcome: "no_passages", citations: [] });
    expect(calls).toHaveLength(0);
  });

  it("does not ask the model when the user has no documents", async () => {
    const user = await newUser();
    const { llm, calls } = spy(createFakeLLM());
    const out = streamed(await ask(buildApp(llm), user, { question: "anything at all" }));
    expect(out.sources.status).toBe("no_documents");
    expect(out.done?.outcome).toBe("no_passages");
    expect(calls).toHaveLength(0);
  });

  it("never gives the model another user's passages", async () => {
    const owner = await newUser();
    await readyDocument(owner);
    const other = await newUser();
    const { llm, calls } = spy(createFakeLLM());
    const out = streamed(await ask(buildApp(llm), other, { question: "lava flows downhill" }));
    expect(out.sources.status).toBe("no_documents");
    expect(calls).toHaveLength(0);
  });

  it("sends an error event when the model fails after the answer began", async () => {
    const user = await newUser();
    await readyDocument(user);
    const llm = failingLLM(new LLMError("network", "Ollama is not running at localhost:11434"));
    const out = streamed(await ask(buildApp(llm), user, { question: "lava flows downhill" }));
    expect(out.text).toBe("The tenant ");
    expect(out.done).toBeUndefined();
    expect(out.error).toEqual({ code: "SERVICE_UNAVAILABLE", message: ANSWER_MESSAGES.ollamaDown });
  });

  it("tells the user the exact pull command when the model is not downloaded", async () => {
    const user = await newUser();
    await readyDocument(user);
    const llm = failingLLM(new LLMError("model_not_found", "no model"), []);
    const out = streamed(await ask(buildApp(llm), user, { question: "lava flows downhill" }));
    expect(out.error?.message).toContain('ollama pull qwen3:4b"');
  });

  it("marks an answer that reached the output limit as cut off", async () => {
    const user = await newUser();
    await readyDocument(user);
    const out = streamed(
      await ask(buildApp(createFakeLLM(), { LLM_MAX_OUTPUT_TOKENS: "64" }), user, {
        question: "lava flows downhill",
      }),
    );
    // 64 words is more than the fake's answer: it finishes.
    expect(out.done?.outcome).toBe("answered");

    const fake = createFakeLLM();
    const short: LLMProvider = {
      info: fake.info,
      generate: (messages, options) => fake.generate(messages, { ...options, maxOutputTokens: 2 }),
    };
    const cut = streamed(await ask(buildApp(short), user, { question: "lava flows downhill" }));
    expect(cut.done?.outcome).toBe("cut_off");
  });

  it("answers 503, before any stream, when answers are off", async () => {
    const user = await newUser();
    const res = await ask(buildApp(undefined, { LLM_PROVIDER: "none" }), user, {
      question: "lava",
    });
    expect(res.status).toBe(503);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(errorOf(res)).toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      message: ANSWER_MESSAGES.off,
    });
  });

  it("requires sign-in and a question", async () => {
    const user = await newUser();
    const app = buildApp(createFakeLLM());
    expect((await ask(app, undefined, { question: "lava" })).status).toBe(401);
    const empty = await ask(app, user, { question: "   " });
    expect(empty.status).toBe(400);
    expect(errorOf(empty).code).toBe("VALIDATION_ERROR");
  });

  it("limits how many questions a user asks", async () => {
    const user = await newUser();
    const app = buildApp(createFakeLLM(), { ANSWER_RATE_LIMIT_MAX: "1" });
    expect((await ask(app, user, { question: "lava" })).status).toBe(200);
    const limited = await ask(app, user, { question: "lava" });
    expect(limited.status).toBe(429);
    expect(errorOf(limited).message).toMatch(/Too many questions/);
  });

  it("logs counts and timings, never the question or the answer", async () => {
    const user = await newUser();
    await readyDocument(user);
    streamed(await ask(buildApp(createFakeLLM()), user, { question: "where do lava flows go" }));
    const line = logs.find((l) => l.includes('"msg":"answer"'));
    expect(line).toBeDefined();
    expect(JSON.parse(line ?? "{}")).toMatchObject({
      outcome: "answered",
      passages: 1,
      citations: 1,
    });
    const all = logs.join("\n");
    expect(all).not.toContain("lava flows go");
    expect(all).not.toContain("Volcanoes erupt");
  });

  it("stops the model when the browser closes the connection", async () => {
    const user = await newUser();
    await readyDocument(user);
    let aborted: () => void = () => undefined;
    const sawAbort = new Promise<void>((resolve) => (aborted = resolve));
    const slow: LLMProvider = {
      info: createFakeLLM().info,
      async *generate(_messages, { signal }) {
        signal?.addEventListener("abort", () => aborted(), { once: true });
        for (;;) {
          if (signal?.aborted) throw new LLMError("cancelled", "cancelled");
          yield { type: "text", text: "more " };
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      },
    };
    const server = buildApp(slow).listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await new Promise<void>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            path: "/api/answer",
            method: "POST",
            headers: { "content-type": "application/json", authorization: user.auth },
          },
          (res) => {
            res.once("data", () => {
              req.destroy();
              resolve();
            });
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ question: "lava flows downhill" }));
      });
      await sawAbort;
      await expect.poll(() => logs.some((l) => l.includes('"outcome":"cancelled"'))).toBe(true);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
