import { pino } from "pino";
import { geminiOk, ollamaOk, openAIOk, startFakeServer } from "../../test/fake-embedding-server";
import { INPUT_FORMATS } from "./catalog";
import { createEmbeddingClient } from "./embedding-client";
import { createFakeTransport } from "./fake";
import { createGeminiTransport } from "./gemini";
import { createOllamaTransport } from "./ollama";
import { createOpenAICompatibleTransport } from "./openai-compatible";
import { describeProviderContract } from "./provider-contract";
import type { EmbeddingTransport } from "./transport";

const logger = pino({ level: "silent" });
const settings = { batchSize: 10, concurrency: 2, timeoutMs: 5_000, maxRetries: 0 };

/** Counts calls, for transports without a server. */
function counted(transport: EmbeddingTransport) {
  let calls = 0;
  return {
    calls: () => calls,
    transport: {
      ...transport,
      embed: (request: Parameters<EmbeddingTransport["embed"]>[0]) => {
        calls++;
        return transport.embed(request);
      },
    },
  };
}

describeProviderContract("fake (no meaning, tests only)", () => {
  const { transport, calls } = counted(createFakeTransport({ dimensions: 32 }));
  return Promise.resolve({
    provider: createEmbeddingClient(transport, settings, { logger }),
    requestCount: calls,
    close: () => Promise.resolve(),
  });
});

describeProviderContract("gemini adapter, against a local fake server", async () => {
  const server = await startFakeServer(geminiOk(48));
  const transport = createGeminiTransport({
    apiKey: "test-gemini-key-1234567890",
    model: "gemini-embedding-2",
    dimensions: 48,
    baseUrl: `${server.url}/v1beta`,
    maxInputTokens: 8192,
    maxBatchSize: 100,
    maxBatchTokens: 100_000,
    inputFormat: INPUT_FORMATS.geminiTaskPrefix,
  });
  return {
    provider: createEmbeddingClient(transport, settings, { logger }),
    requestCount: () => server.requests.length,
    close: () => server.close(),
  };
});

describeProviderContract("openai-compatible adapter, against a local fake server", async () => {
  // Answers in reverse order, as OpenAI is allowed to: the index puts it right.
  const server = await startFakeServer(openAIOk(40, { shuffle: true }));
  const transport = createOpenAICompatibleTransport({
    baseUrl: `${server.url}/v1`,
    apiKey: undefined,
    model: "embeddinggemma",
    dimensions: 40,
    sendDimensions: false,
    maxInputTokens: 2048,
    maxBatchSize: 256,
    maxBatchTokens: 100_000,
    inputFormat: INPUT_FORMATS.geminiTaskPrefix,
  });
  return {
    provider: createEmbeddingClient(transport, settings, { logger }),
    requestCount: () => server.requests.length,
    close: () => server.close(),
  };
});

describeProviderContract(
  "ollama adapter (native /api/embed), against a local fake server",
  async () => {
    const server = await startFakeServer(ollamaOk(32));
    const transport = createOllamaTransport({
      baseUrl: server.url,
      model: "qwen3-embedding:0.6b",
      dimensions: 32,
      sendDimensions: true,
      contextLength: 8192,
      maxInputTokens: 8192,
      maxBatchSize: 8,
      maxBatchTokens: 8192,
      inputFormat: INPUT_FORMATS.qwen3Instruct,
    });
    return {
      provider: createEmbeddingClient(transport, settings, { logger }),
      requestCount: () => server.requests.length,
      close: () => server.close(),
    };
  },
);
