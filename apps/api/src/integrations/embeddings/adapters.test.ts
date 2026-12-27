import { EmbeddingError, normalize, type EmbeddingProvider } from "@pdf-chat/ai-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  geminiOk,
  memoryLogger,
  openAIOk,
  recordingSleep,
  requestTexts,
  startFakeServer,
  type FakeServer,
  type Handler,
  type Reply,
} from "../../test/fake-embedding-server";
import { INPUT_FORMATS } from "./catalog";
import { createEmbeddingClient, type EmbeddingClientSettings } from "./embedding-client";
import { fakeVector } from "./fake";
import { createGeminiTransport } from "./gemini";
import { createOpenAICompatibleTransport } from "./openai-compatible";

const DIMENSIONS = 24;
const KEY = "sk-test-SECRET-key-0123456789abcdef";

interface Built {
  provider: EmbeddingProvider;
  lines: string[];
  delays: number[];
}

interface AdapterCase {
  name: string;
  ok: Handler;
  build(
    server: FakeServer,
    settings?: Partial<EmbeddingClientSettings>,
    dimensions?: number,
  ): Built;
  /** The text a document is sent as. */
  sent: (text: string) => string;
  replies: {
    badKey: Reply;
    rateLimited: Reply;
    retryAfter2s: Reply;
    retryAfter120s: Reply;
    serverError: Reply;
    quota: Reply;
    badRequest: Reply;
    echoesSecrets(text: string): Reply;
  };
}

const DEFAULTS: EmbeddingClientSettings = {
  batchSize: 10,
  concurrency: 2,
  timeoutMs: 5_000,
  maxRetries: 3,
};

function client(
  transport: Parameters<typeof createEmbeddingClient>[0],
  settings: Partial<EmbeddingClientSettings> = {},
): Built {
  const { logger, lines } = memoryLogger();
  const { sleep, delays } = recordingSleep();
  const provider = createEmbeddingClient(
    transport,
    { ...DEFAULTS, ...settings },
    { logger, sleep, random: () => 0.5 },
  );
  return { provider, lines, delays };
}

const googleError = (code: number, status: string, message: string, details: unknown[] = []) => ({
  error: { code, status, message, details },
});

const gemini: AdapterCase = {
  name: "gemini",
  ok: geminiOk(DIMENSIONS),
  build: (server, settings, dimensions = DIMENSIONS) =>
    client(
      createGeminiTransport({
        apiKey: KEY,
        model: "gemini-embedding-2",
        dimensions,
        baseUrl: `${server.url}/v1beta`,
        maxInputTokens: 8192,
        maxBatchSize: 100,
        maxBatchTokens: 100_000,
        inputFormat: INPUT_FORMATS.geminiTaskPrefix,
      }),
      settings,
    ),
  sent: (text) => `title: none | text: ${text}`,
  replies: {
    badKey: {
      status: 400,
      body: googleError(
        400,
        "INVALID_ARGUMENT",
        "API key not valid. Please pass a valid API key.",
        [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" }],
      ),
    },
    rateLimited: {
      status: 429,
      body: googleError(
        429,
        "RESOURCE_EXHAUSTED",
        "Resource has been exhausted (e.g. check quota).",
      ),
    },
    retryAfter2s: {
      status: 429,
      body: googleError(429, "RESOURCE_EXHAUSTED", "You exceeded your current quota", [
        {
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [{ quotaId: "EmbedContentRequestsPerMinutePerProjectPerModel-FreeTier" }],
        },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "2s" },
      ]),
    },
    retryAfter120s: {
      status: 429,
      body: googleError(429, "RESOURCE_EXHAUSTED", "slow down", [
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "120s" },
      ]),
    },
    serverError: { status: 503, body: googleError(503, "UNAVAILABLE", "The model is overloaded.") },
    quota: {
      status: 429,
      body: googleError(429, "RESOURCE_EXHAUSTED", "You exceeded your current quota", [
        {
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [{ quotaId: "EmbedContentRequestsPerDayPerProjectPerModel-FreeTier" }],
        },
      ]),
    },
    badRequest: {
      status: 404,
      body: googleError(404, "NOT_FOUND", "models/nope is not found for API version v1beta"),
    },
    echoesSecrets: (text) => ({
      status: 400,
      body: googleError(400, "INVALID_ARGUMENT", `Bad key ${KEY} for input: ${text}`),
    }),
  },
};

const openAI: AdapterCase = {
  name: "openai-compatible",
  ok: openAIOk(DIMENSIONS, { shuffle: true }),
  build: (server, settings, dimensions = DIMENSIONS) =>
    client(
      createOpenAICompatibleTransport({
        baseUrl: `${server.url}/v1`,
        apiKey: KEY,
        model: "text-embedding-3-small",
        dimensions,
        sendDimensions: true,
        maxInputTokens: 8192,
        maxBatchSize: 2048,
        maxBatchTokens: 300_000,
        inputFormat: INPUT_FORMATS.none,
      }),
      settings,
    ),
  sent: (text) => text,
  replies: {
    badKey: {
      status: 401,
      body: {
        error: {
          message: "Incorrect API key provided: sk-test-********cdef.",
          type: "invalid_request_error",
          code: "invalid_api_key",
        },
      },
    },
    rateLimited: {
      status: 429,
      body: {
        error: { message: "Rate limit reached", type: "requests", code: "rate_limit_exceeded" },
      },
    },
    retryAfter2s: {
      status: 429,
      headers: { "retry-after": "2" },
      body: { error: { message: "Rate limit reached", code: "rate_limit_exceeded" } },
    },
    retryAfter120s: {
      status: 429,
      headers: { "retry-after": "120" },
      body: { error: { message: "Rate limit reached", code: "rate_limit_exceeded" } },
    },
    serverError: {
      status: 503,
      body: { error: { message: "overloaded", type: "service_unavailable_error" } },
    },
    quota: {
      status: 429,
      body: { error: { message: "You exceeded your current quota", type: "insufficient_quota" } },
    },
    badRequest: { status: 404, body: { error: 'model "nope" not found, try pulling it first' } },
    echoesSecrets: (text) => ({
      status: 400,
      body: { error: { message: `Bad key ${KEY} for input: ${text}` } },
    }),
  },
};

async function failure(promise: Promise<unknown>): Promise<EmbeddingError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof EmbeddingError) return error;
    throw error;
  }
  throw new Error("expected the call to fail");
}

describe.each([gemini, openAI])("$name adapter against a local fake server", (adapter) => {
  let server: FakeServer;
  beforeEach(async () => {
    server = await startFakeServer(adapter.ok);
  });
  afterEach(async () => {
    await server.close();
  });

  it("embeds texts, as unit vectors of what the model was sent", async () => {
    const { provider } = adapter.build(server);
    const texts = ["first passage", "second passage", "third"];
    const result = await provider.embedDocuments(texts);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.method).toBe("POST");
    expect(requestTexts(server.requests[0]!)).toEqual(texts.map(adapter.sent));
    texts.forEach((text, i) => {
      expect(result.vectors[i]).toEqual(normalize(fakeVector(adapter.sent(text), DIMENSIONS)));
    });
    expect(result.usage).toEqual({ inputTokens: 15 });
    expect(result.stats).toMatchObject({ requests: 1, retries: 0 });
  });

  it("batches by item count and keeps the order across batches", async () => {
    const { provider } = adapter.build(server, { batchSize: 10, concurrency: 3 });
    const texts = Array.from({ length: 25 }, (_, i) => `text number ${i}`);
    const result = await provider.embedDocuments(texts);
    expect(server.requests.map((r) => requestTexts(r).length).sort()).toEqual([10, 10, 5]);
    texts.forEach((text, i) => {
      expect(result.vectors[i]).toEqual(normalize(fakeVector(adapter.sent(text), DIMENSIONS)));
    });
    expect(result.usage).toEqual({ inputTokens: 125 });
  });

  it("batches by tokens too", async () => {
    const { provider } = adapter.build(server, { batchSize: 100 });
    // 70 texts of about 4,000 estimated tokens: 280,000 in all, over either
    // provider's per-request token cap (after the margin), under 100 items.
    const long = "word ".repeat(4000).trim();
    const texts = Array.from({ length: 70 }, (_, i) => `${i} ${long}`);
    const result = await provider.embedDocuments(texts);
    expect(server.requests.length).toBeGreaterThan(1);
    // Requests run concurrently, so they arrive in any order.
    expect(server.requests.flatMap(requestTexts).sort()).toEqual(texts.map(adapter.sent).sort());
    expect(result.vectors).toHaveLength(70);
  });

  it("retries a rate limit with backoff and succeeds", async () => {
    const { provider, delays } = adapter.build(server);
    server.queue(adapter.replies.rateLimited);
    const result = await provider.embedDocuments(["a", "b"]);
    expect(server.requests).toHaveLength(2);
    expect(result.stats).toMatchObject({ requests: 2, retries: 1 });
    // First retry: between half and all of 500 ms; random() = 0.5 gives 375.
    expect(delays).toEqual([375]);
  });

  it("waits as long as Retry-After asks", async () => {
    const { provider, delays } = adapter.build(server);
    server.queue(adapter.replies.retryAfter2s);
    await provider.embedDocuments(["a"]);
    expect(server.requests).toHaveLength(2);
    expect(delays).toHaveLength(1);
    expect(delays[0]).toBeGreaterThanOrEqual(2000);
    expect(delays[0]).toBeLessThanOrEqual(2200);
  });

  it("does not wait for a Retry-After over a minute: fails as temporary", async () => {
    const { provider, delays } = adapter.build(server);
    server.queue(adapter.replies.retryAfter120s);
    const error = await failure(provider.embedDocuments(["a"]));
    expect(error).toMatchObject({ kind: "rate_limited", temporary: true, retryAfterMs: 120_000 });
    expect(server.requests).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it("retries server errors, then gives up as temporary", async () => {
    const { provider, delays } = adapter.build(server, { maxRetries: 2 });
    server.queue(
      adapter.replies.serverError,
      adapter.replies.serverError,
      adapter.replies.serverError,
    );
    const error = await failure(provider.embedDocuments(["a"]));
    expect(error).toMatchObject({
      kind: "server_error",
      status: 503,
      temporary: true,
      attempts: 3,
    });
    expect(server.requests).toHaveLength(3);
    expect(delays).toEqual([375, 750]);
  });

  it("recovers when a server error clears", async () => {
    const { provider } = adapter.build(server);
    server.queue(adapter.replies.serverError);
    await expect(provider.embedDocuments(["a"])).resolves.toMatchObject({
      stats: { requests: 2, retries: 1 },
    });
  });

  it("times out a request that never answers, and does not retry it", async () => {
    const { provider } = adapter.build(server, { timeoutMs: 200 });
    server.queue({ hang: true });
    const started = Date.now();
    const error = await failure(provider.embedDocuments(["a"]));
    expect(error).toMatchObject({ kind: "timeout", temporary: true });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(server.requests).toHaveLength(1);
  });

  it("fails at once on a bad key", async () => {
    const { provider, delays } = adapter.build(server);
    server.queue(adapter.replies.badKey);
    const error = await failure(provider.embedDocuments(["a"]));
    expect(error).toMatchObject({ kind: "authentication", temporary: false });
    expect(server.requests).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it("fails at once on an exhausted quota", async () => {
    const { provider, delays } = adapter.build(server);
    server.queue(adapter.replies.quota);
    const error = await failure(provider.embedDocuments(["a"]));
    expect(error).toMatchObject({ kind: "quota_exhausted", temporary: false, status: 429 });
    expect(server.requests).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it("fails at once on an invalid request, with the provider's reason", async () => {
    const { provider } = adapter.build(server);
    server.queue(adapter.replies.badRequest);
    const error = await failure(provider.embedDocuments(["a"]));
    expect(error).toMatchObject({ kind: "invalid_request", temporary: false, status: 404 });
    expect(error.message).toMatch(/not found/);
    expect(server.requests).toHaveLength(1);
  });

  it("rejects vectors of the wrong dimensions", async () => {
    const { provider } = adapter.build(server, {}, DIMENSIONS + 1);
    const error = await failure(provider.embedDocuments(["a"]));
    expect(error).toMatchObject({ kind: "invalid_response", temporary: false });
    expect(error.message).toMatch(/24 dimensions, expected 25/);
  });

  it.each<[string, Reply]>([
    ["a body that is not JSON", { raw: "<html>proxy error</html>" }],
    ["JSON without embeddings", { body: { hello: "world" } }],
    ["too few embeddings", { body: { embeddings: [], data: [] } }],
  ])("rejects %s", async (_label, reply) => {
    const { provider } = adapter.build(server);
    server.queue(reply);
    const error = await failure(provider.embedDocuments(["a", "b"]));
    expect(error).toMatchObject({ kind: "invalid_response", temporary: false });
  });

  it("rejects NaN and non-numbers in a vector", async () => {
    const { provider } = adapter.build(server);
    const bad = Array.from({ length: DIMENSIONS }, (_, i) => (i === 3 ? "NaN" : 0.1));
    server.queue({
      body: { embeddings: [{ values: bad }], data: [{ index: 0, embedding: bad }] },
    });
    const error = await failure(provider.embedDocuments(["a"]));
    expect(error).toMatchObject({ kind: "invalid_response" });
  });

  it("cancels a request in flight", async () => {
    const { provider } = adapter.build(server);
    server.queue({ hang: true });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const error = await failure(provider.embedDocuments(["a"], { signal: controller.signal }));
    expect(error).toMatchObject({ kind: "cancelled", temporary: true });
    expect(server.requests).toHaveLength(1);
  });

  it("cancels the remaining batches when one fails", async () => {
    const { provider } = adapter.build(server, { batchSize: 1, concurrency: 1 });
    server.queue(adapter.replies.badKey);
    const error = await failure(provider.embedDocuments(["a", "b", "c", "d"]));
    expect(error.kind).toBe("authentication");
    expect(server.requests).toHaveLength(1);
  });

  it("reports an unreachable server as a temporary network error", async () => {
    const { provider } = adapter.build(server);
    await server.close();
    const error = await failure(provider.embedDocuments(["a"]));
    expect(error).toMatchObject({ kind: "network", temporary: true });
    expect(error.message).toMatch(/could not reach 127\.0\.0\.1/);
  });

  it("never puts the key or the text in errors or logs", async () => {
    const { provider, lines } = adapter.build(server);
    const secretText = "Confidential salary figures for the board meeting";
    // A server that quotes both back in its error message.
    server.queue(adapter.replies.echoesSecrets(adapter.sent(secretText)));
    const error = await failure(provider.embedDocuments([secretText]));
    const everything = [error.message, String(error.stack), JSON.stringify(error), ...lines].join(
      "\n",
    );
    expect(everything).not.toContain(KEY);
    expect(everything).not.toContain("Confidential salary");
    expect(error.message).toMatch(/withheld/);

    await provider.embedDocuments([secretText, "another private sentence here"]);
    const vector = normalize(fakeVector(adapter.sent(secretText), DIMENSIONS));
    const logs = lines.join("\n");
    expect(logs).not.toContain(KEY);
    expect(logs).not.toContain("Confidential");
    expect(logs).not.toContain("private sentence");
    expect(logs).not.toContain(String(vector.find((x) => x !== 0)));
    // And the logs say what happened.
    const done = lines.map((line) => JSON.parse(line) as Record<string, unknown>).at(-1);
    expect(done).toMatchObject({
      provider: adapter.name,
      batchSize: 2,
      retries: 0,
      msg: "embedding batch done",
    });
    expect(done).toHaveProperty("latencyMs");
    expect(done).toHaveProperty("inputTokens");
    expect(done).toHaveProperty("model");
  });
});

describe("gemini request details", () => {
  let server: FakeServer;
  beforeEach(async () => {
    server = await startFakeServer(geminiOk(DIMENSIONS));
  });
  afterEach(async () => {
    await server.close();
  });

  it("sends the key in a header, one request per text, and refuses truncation", async () => {
    const { provider } = gemini.build(server);
    await provider.embedDocuments(["alpha", "beta"]);
    const [request] = server.requests;
    expect(request?.path).toBe("/v1beta/models/gemini-embedding-2:batchEmbedContents");
    expect(request?.path).not.toContain(KEY);
    expect(request?.headers["x-goog-api-key"]).toBe(KEY);
    expect(request?.body).toEqual({
      requests: ["alpha", "beta"].map((text) => ({
        model: "models/gemini-embedding-2",
        content: { parts: [{ text: `title: none | text: ${text}` }] },
        embedContentConfig: { outputDimensionality: DIMENSIONS, autoTruncate: false },
      })),
    });
  });

  it("formats a query differently from a document", async () => {
    const { provider } = gemini.build(server);
    await provider.embedQuery("where is the cat?");
    expect(requestTexts(server.requests[0]!)).toEqual([
      "task: search result | query: where is the cat?",
    ]);
  });

  it("uses task types instead of prefixes for gemini-embedding-001", async () => {
    const { provider } = client(
      createGeminiTransport({
        apiKey: KEY,
        model: "gemini-embedding-001",
        dimensions: DIMENSIONS,
        baseUrl: `${server.url}/v1beta`,
        maxInputTokens: 2048,
        maxBatchSize: 100,
        maxBatchTokens: 100_000,
        inputFormat: INPUT_FORMATS.geminiTaskType,
      }),
    );
    await provider.embedDocuments(["alpha"]);
    await provider.embedQuery("question");
    const configs = server.requests.map(
      (r) =>
        (r.body as { requests: { embedContentConfig: unknown; content: unknown }[] }).requests[0],
    );
    expect(configs[0]).toMatchObject({
      content: { parts: [{ text: "alpha" }] },
      embedContentConfig: { taskType: "RETRIEVAL_DOCUMENT", autoTruncate: false },
    });
    expect(configs[1]).toMatchObject({
      content: { parts: [{ text: "question" }] },
      embedContentConfig: { taskType: "RETRIEVAL_QUERY" },
    });
    expect(provider.info.inputFormat).toBe("gemini-task-type-v1");
  });

  it("treats a 400 'input too long' from the server as input_too_long", async () => {
    const { provider } = gemini.build(server);
    server.queue({
      status: 400,
      body: googleError(
        400,
        "INVALID_ARGUMENT",
        "The input token count exceeds the maximum number of tokens allowed.",
      ),
    });
    await expect(provider.embedDocuments(["a"])).rejects.toMatchObject({ kind: "input_too_long" });
  });
});

describe("openai-compatible request details", () => {
  let server: FakeServer;
  beforeEach(async () => {
    server = await startFakeServer(openAIOk(DIMENSIONS));
  });
  afterEach(async () => {
    await server.close();
  });

  it("sends the key as a bearer token and asks for shortened vectors", async () => {
    const { provider } = openAI.build(server);
    await provider.embedDocuments(["alpha"]);
    const [request] = server.requests;
    expect(request?.path).toBe("/v1/embeddings");
    expect(request?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(request?.body).toEqual({
      model: "text-embedding-3-small",
      input: ["alpha"],
      encoding_format: "float",
      dimensions: DIMENSIONS,
    });
  });

  it("sends no key and no dimensions to a local server that needs neither (Ollama)", async () => {
    const { provider } = client(
      createOpenAICompatibleTransport({
        baseUrl: `${server.url}/v1`,
        apiKey: undefined,
        model: "nomic-embed-text",
        dimensions: DIMENSIONS,
        sendDimensions: false,
        maxInputTokens: 2048,
        maxBatchSize: 256,
        maxBatchTokens: 100_000,
        inputFormat: INPUT_FORMATS.nomicSearchPrefix,
      }),
    );
    await provider.embedQuery("cats");
    const [request] = server.requests;
    expect(request?.headers.authorization).toBeUndefined();
    expect(request?.body).toEqual({
      model: "nomic-embed-text",
      input: ["search_query: cats"],
      encoding_format: "float",
    });
  });

  it("honours retry-after-ms", async () => {
    const { provider, delays } = openAI.build(server);
    server.queue({
      status: 429,
      headers: { "retry-after-ms": "1500" },
      body: { error: { message: "x" } },
    });
    await provider.embedDocuments(["a"]);
    expect(delays[0]).toBeGreaterThanOrEqual(1500);
    expect(delays[0]).toBeLessThanOrEqual(1650);
  });

  it("rejects duplicate or out-of-range indexes", async () => {
    const { provider } = openAI.build(server);
    const v = Array.from({ length: DIMENSIONS }, () => 1);
    server.queue(
      {
        body: {
          data: [
            { index: 0, embedding: v },
            { index: 0, embedding: v },
          ],
        },
      },
      {
        body: {
          data: [
            { index: 0, embedding: v },
            { index: 5, embedding: v },
          ],
        },
      },
    );
    await expect(provider.embedDocuments(["a", "b"])).rejects.toMatchObject({
      kind: "invalid_response",
      message: expect.stringMatching(/appears twice/) as unknown,
    });
    await expect(provider.embedDocuments(["a", "b"])).rejects.toMatchObject({
      kind: "invalid_response",
      message: expect.stringMatching(/invalid index/) as unknown,
    });
  });

  it("accepts a server that sends no indexes, in order", async () => {
    const { provider } = openAI.build(server);
    const a = fakeVector("a", DIMENSIONS);
    const b = fakeVector("b", DIMENSIONS);
    server.queue({ body: { data: [{ embedding: a }, { embedding: b }] } });
    const result = await provider.embedDocuments(["a", "b"]);
    expect(result.vectors).toEqual([normalize(a), normalize(b)]);
    expect(result.usage).toBeUndefined();
  });

  it("reads OpenAI's context_length_exceeded as input_too_long", async () => {
    const { provider } = openAI.build(server);
    server.queue({
      status: 400,
      body: {
        error: {
          message: "too many",
          type: "invalid_request_error",
          code: "context_length_exceeded",
        },
      },
    });
    await expect(provider.embedDocuments(["a"])).rejects.toMatchObject({ kind: "input_too_long" });
  });
});
