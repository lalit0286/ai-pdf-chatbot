import type { EmbeddingProvider } from "@pdf-chat/ai-core";
import type { Logger } from "pino";
import type { EmbeddingConfig } from "./config";
import { createEmbeddingClient, type EmbeddingClientDeps } from "./embedding-client";
import { createFakeTransport } from "./fake";
import { createGeminiTransport } from "./gemini";
import { createOllamaTransport } from "./ollama";
import { createOpenAICompatibleTransport } from "./openai-compatible";
import type { EmbeddingTransport } from "./transport";

export interface CreateProviderDeps extends Omit<EmbeddingClientDeps, "logger"> {
  logger: Logger;
  /** The process's NODE_ENV. The fake provider is refused unless it is "test". */
  nodeEnv: string;
}

/** The one place that turns configuration into a provider. */
export function createEmbeddingProvider(
  config: EmbeddingConfig,
  deps: CreateProviderDeps,
): EmbeddingProvider {
  const { nodeEnv, ...clientDeps } = deps;
  return createEmbeddingClient(transportFor(config, nodeEnv), config.client, clientDeps);
}

function transportFor(config: EmbeddingConfig, nodeEnv: string): EmbeddingTransport {
  switch (config.provider) {
    case "ollama":
      if (config.contextLength === undefined) throw new Error("Ollama needs a context length");
      return createOllamaTransport({
        baseUrl: config.baseUrl,
        model: config.model,
        dimensions: config.dimensions,
        sendDimensions: config.sendDimensions,
        contextLength: config.contextLength,
        maxInputTokens: config.maxInputTokens,
        maxBatchSize: config.maxBatchSize,
        maxBatchTokens: config.maxBatchTokens,
        inputFormat: config.inputFormat,
      });
    case "gemini":
      if (!config.apiKey) throw new Error("Gemini needs EMBEDDING_API_KEY");
      return createGeminiTransport({
        apiKey: config.apiKey,
        model: config.model,
        dimensions: config.dimensions,
        baseUrl: config.baseUrl,
        maxInputTokens: config.maxInputTokens,
        maxBatchSize: config.maxBatchSize,
        maxBatchTokens: config.maxBatchTokens,
        inputFormat: config.inputFormat,
      });
    case "openai-compatible":
      return createOpenAICompatibleTransport({
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
        model: config.model,
        dimensions: config.dimensions,
        sendDimensions: config.sendDimensions,
        maxInputTokens: config.maxInputTokens,
        maxBatchSize: config.maxBatchSize,
        maxBatchTokens: config.maxBatchTokens,
        inputFormat: config.inputFormat,
      });
    case "fake":
      // Checked by the configuration already; checked again here so no other
      // path (a test helper, a script) can build it outside tests.
      if (nodeEnv !== "test") {
        throw new Error("The fake embedding provider is for automated tests only (NODE_ENV=test)");
      }
      return createFakeTransport({ dimensions: config.dimensions });
  }
}
