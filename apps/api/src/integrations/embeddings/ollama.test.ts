import { createServer } from "node:net";
import { EmbeddingError } from "@pdf-chat/ai-core";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ollamaOk,
  requestTexts,
  startFakeServer,
  type FakeServer,
} from "../../test/fake-embedding-server";
import { INPUT_FORMATS } from "./catalog";
import { createEmbeddingClient } from "./embedding-client";
import { createOllamaTransport, type OllamaOptions } from "./ollama";
import { checkOllama } from "./ollama-status";

const MODEL = "qwen3-embedding:0.6b";
const SETTINGS = { batchSize: 8, concurrency: 1, timeoutMs: 5000, maxRetries: 2 };

let server: FakeServer;
beforeEach(async () => {
  server = await startFakeServer(ollamaOk(16));
});
afterEach(async () => {
  await server.close();
});

function provider(options: Partial<OllamaOptions> = {}, baseUrl = server.url) {
  const transport = createOllamaTransport({
    baseUrl,
    model: MODEL,
    dimensions: 16,
    sendDimensions: false,
    contextLength: 8192,
    maxInputTokens: 8192,
    maxBatchSize: 8,
    maxBatchTokens: 8192,
    inputFormat: INPUT_FORMATS.qwen3Instruct,
    ...options,
  });
  return createEmbeddingClient(transport, SETTINGS, {
    logger: pino({ level: "silent" }),
    sleep: () => Promise.resolve(),
  });
}

async function embeddingError(promise: Promise<unknown>): Promise<EmbeddingError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof EmbeddingError) return error;
    throw error;
  }
  throw new Error("expected an EmbeddingError");
}

/** A port on this machine where nothing listens. */
async function closedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

describe("the Ollama adapter", () => {
  it("posts to /api/embed with truncation off and the context length set, without a key", async () => {
    await provider().embedDocuments(["first passage", "second passage"]);
    const [request] = server.requests;
    expect(request?.path).toBe("/api/embed");
    expect(request?.headers.authorization).toBeUndefined();
    expect(request?.body).toEqual({
      model: MODEL,
      input: ["first passage", "second passage"],
      truncate: false,
      options: { num_ctx: 8192 },
    });
  });

  it("adds the instruction to questions only", async () => {
    const p = provider();
    await p.embedDocuments(["The warranty lasts two years."]);
    await p.embedQuery("How long is the warranty?");
    const [documents, query] = server.requests.map(requestTexts);
    expect(documents).toEqual(["The warranty lasts two years."]);
    expect(query).toEqual([
      "Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery:How long is the warranty?",
    ]);
  });

  it("sends dimensions only to shorten the vectors", async () => {
    await provider({ dimensions: 16, sendDimensions: true }).embedQuery("q");
    expect(server.requests[0]?.body).toMatchObject({ dimensions: 16 });
  });

  it("reports Ollama's token count, and normalizes the vectors", async () => {
    const result = await provider().embedDocuments(["a b c"]);
    expect(result.usage).toEqual({ inputTokens: 5 });
    const [vector] = result.vectors;
    expect(Math.hypot(...(vector ?? []))).toBeCloseTo(1, 6);
  });

  it("fails clearly, with the pull command, when the model is not downloaded", async () => {
    // Ollama 0.40.26's real answer for a model that was never pulled.
    server.queue({ status: 404, body: { error: `model '${MODEL}' not found` } });
    const error = await embeddingError(provider().embedQuery("q"));
    expect(error).toMatchObject({ kind: "model_not_found", temporary: false });
    expect(error.message).toContain(`ollama pull ${MODEL}`);
    expect(server.requests).toHaveLength(1);
  });

  // The status and wording Ollama 0.40.26 really sends (checked 2026-12-28); the docs give neither.
  it("refuses an input longer than the context instead of shortening it", async () => {
    server.queue({
      status: 400,
      body: { error: "the input length exceeds the context length" },
    });
    const error = await embeddingError(provider().embedQuery("q"));
    expect(error).toMatchObject({ kind: "input_too_long", temporary: false });
  });

  it("catches an over-long chunk itself before sending anything", async () => {
    const tiny = provider({ contextLength: 512, maxInputTokens: 512, maxBatchTokens: 512 });
    const error = await embeddingError(tiny.embedDocuments(["word ".repeat(1000)]));
    expect(error.kind).toBe("input_too_long");
    expect(server.requests).toHaveLength(0);
  });

  it("treats Ollama not running as temporary, and says how to start it", async () => {
    const error = await embeddingError(
      provider({}, `http://127.0.0.1:${await closedPort()}`).embedQuery("q"),
    );
    expect(error).toMatchObject({ kind: "network", temporary: true });
    expect(error.message).toMatch(/Ollama is not running at 127\.0\.0\.1:\d+.*ollama serve/);
  });

  it("retries Ollama's server errors, like any provider's", async () => {
    server.queue({ status: 500, body: { error: "llama runner process has terminated" } });
    const result = await provider().embedQuery("q");
    expect(result.stats.retries).toBe(1);
  });

  it("tells a missing endpoint apart from a missing model", async () => {
    server.queue({ status: 404, raw: "404 page not found" });
    const error = await embeddingError(provider().embedQuery("q"));
    expect(error.kind).toBe("invalid_request");
    expect(error.message).toMatch(/no \/api\/embed/);
  });
});

describe("checkOllama, at startup", () => {
  it("is ready when the model is there", async () => {
    server.fallback = () => ({ body: { models: [{ name: MODEL, model: MODEL }] } });
    expect(await checkOllama({ baseUrl: server.url, model: MODEL })).toEqual({ state: "ready" });
  });

  it("gives the pull command when the model is missing", async () => {
    server.fallback = () => ({ body: { models: [] } });
    const status = await checkOllama({ baseUrl: server.url, model: MODEL });
    expect(status).toMatchObject({ state: "model_missing" });
    expect(status.state === "model_missing" && status.message).toContain(`ollama pull ${MODEL}`);
  });

  it("says Ollama is not running when nothing answers", async () => {
    const status = await checkOllama({
      baseUrl: `http://127.0.0.1:${await closedPort()}`,
      model: MODEL,
    });
    expect(status).toMatchObject({ state: "not_running" });
  });
});
