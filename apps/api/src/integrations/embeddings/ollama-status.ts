import type { Logger } from "pino";
import type { EmbeddingConfig } from "./config";

export type OllamaStatus =
  | { state: "ready" }
  | { state: "not_running"; message: string }
  | { state: "model_missing"; message: string };

/**
 * Asks the local Ollama which models it has (GET /api/tags): no text is sent.
 * For startup messages only; the embedding job handles the same cases itself.
 */
export async function checkOllama(
  config: { baseUrl: string; model: string },
  {
    timeoutMs = 3000,
    meanwhile = "Documents wait at Text extracted / Embedding and are retried automatically.",
  }: {
    timeoutMs?: number;
    /** What happens until it is running, for the message. */
    meanwhile?: string;
  } = {},
): Promise<OllamaStatus> {
  const host = new URL(config.baseUrl).host;
  let names: string[];
  try {
    const response = await fetch(`${config.baseUrl}/api/tags`, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    const body = (await response.json()) as { models?: { name?: unknown; model?: unknown }[] };
    names = (body.models ?? []).flatMap((m) =>
      [m.name, m.model].filter((n): n is string => typeof n === "string"),
    );
  } catch {
    return {
      state: "not_running",
      message: `Ollama is not running at ${host}. Start the Ollama app or run \`ollama serve\`. ${meanwhile}`,
    };
  }
  const wanted = config.model.includes(":") ? config.model : `${config.model}:latest`;
  if (!names.includes(wanted) && !names.includes(config.model)) {
    return {
      state: "model_missing",
      message: `Ollama does not have the model "${config.model}". Download it with: ollama pull ${config.model}`,
    };
  }
  return { state: "ready" };
}

/** Logs the outcome of checkOllama; never throws. */
export async function reportOllamaStatus(config: EmbeddingConfig, logger: Logger): Promise<void> {
  const status = await checkOllama(config);
  if (status.state === "ready") {
    logger.info({ model: config.model, contextLength: config.contextLength }, "ollama ready");
  } else if (status.state === "not_running") {
    logger.warn(status.message);
  } else {
    logger.error(status.message);
  }
}
