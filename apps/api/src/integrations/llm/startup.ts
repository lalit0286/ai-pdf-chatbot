import type { LLMProvider } from "@pdf-chat/ai-core";
import type { Logger } from "pino";
import { llmConfigFromEnv, type Env } from "../../config/env";
import { checkOllama } from "../embeddings/ollama-status";
import { createLLMProvider } from "./create-llm-provider";

/**
 * Builds the answer model (no network call) and reports the setup. For
 * Ollama it also asks, without sending any text, whether the model is
 * downloaded. Undefined when answers are off.
 */
export function setUpLLMProvider(env: Env, logger: Logger): LLMProvider | undefined {
  const config = llmConfigFromEnv(env);
  if (!config) {
    logger.warn("answers are off (LLM_PROVIDER=none): the Search page shows passages only");
    return undefined;
  }
  const llm = createLLMProvider(config, { nodeEnv: env.NODE_ENV });
  logger.info(
    {
      provider: config.provider,
      model: config.model,
      contextLength: config.contextLength,
      maxOutputTokens: config.maxOutputTokens,
      think: config.think ?? "model default",
      sampling: config.sampling,
      endpoint: new URL(config.baseUrl).host,
    },
    "answer model configured",
  );
  if (!config.knownModel) {
    logger.warn(
      { model: config.model },
      "this answer model is not in the catalog: no model-card settings, thinking left as the model's default; measure it with `pnpm answer:evaluate`",
    );
  }
  if (config.provider === "ollama") {
    void checkOllama(config, { meanwhile: "Questions get an error until it is." }).then(
      (status) => {
        if (status.state === "ready") logger.info({ model: config.model }, "answer model ready");
        else if (status.state === "not_running") logger.warn(status.message);
        else logger.error(status.message);
      },
    );
  }
  return llm;
}
