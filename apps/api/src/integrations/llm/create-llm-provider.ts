import type { LLMProvider } from "@pdf-chat/ai-core";
import type { LLMConfig } from "./config";
import { createFakeLLM } from "./fake-llm";
import { createOllamaChat } from "./ollama-chat";

/** Builds the configured answer model. No network call. */
export function createLLMProvider(
  config: LLMConfig,
  { nodeEnv }: { nodeEnv: string },
): LLMProvider {
  if (config.provider === "fake") {
    // Checked at load too; checked again so it can never answer real users.
    if (nodeEnv !== "test") throw new Error('LLM_PROVIDER "fake" is for automated tests only');
    return createFakeLLM({ contextLength: config.contextLength });
  }
  return createOllamaChat({
    baseUrl: config.baseUrl,
    model: config.model,
    contextLength: config.contextLength,
    sampling: config.sampling,
    think: config.think,
    idleTimeoutMs: config.idleTimeoutMs,
  });
}
