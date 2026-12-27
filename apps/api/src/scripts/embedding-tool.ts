// Shared by the embedding learning tools (embed-compare, embed-search).
import { styleText } from "node:util";
import {
  EmbeddingError,
  type EmbeddingCallStats,
  type EmbeddingProvider,
  type EmbeddingUsage,
} from "@pdf-chat/ai-core";
import { pino } from "pino";
import { loadEmbeddingConfig, type EmbeddingConfig } from "../integrations/embeddings/config";
import { createEmbeddingProvider } from "../integrations/embeddings/create-embedding-provider";

const color = process.stdout.isTTY;
export const bold = (text: string) => (color ? styleText("bold", text) : text);
export const dim = (text: string) => (color ? styleText("dim", text) : text);

export function fail(message: string, usage?: string): never {
  process.stderr.write(`${message}\n${usage ? `\n${usage}\n` : ""}`);
  process.exit(1);
}

/** Reads the embedding settings from the environment (the root .env) and builds the provider. */
export function providerFromEnv(options: { verbose: boolean }): {
  provider: EmbeddingProvider;
  config: EmbeddingConfig;
} {
  let config: EmbeddingConfig;
  try {
    config = loadEmbeddingConfig(process.env);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  // Batch logs go to stderr, only with --verbose: the report itself shows
  // requests, retries, tokens and latency.
  const logger = pino({ level: options.verbose ? "info" : "error" }, pino.destination(2));
  const provider = createEmbeddingProvider(config, {
    logger,
    nodeEnv: process.env["NODE_ENV"] ?? "development",
  });
  return { provider, config };
}

const isLocal = (host: string) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);

/** Says, before anything is sent, where the text is going and what that means. */
export function warnAboutDataLeaving(config: EmbeddingConfig, what: string): void {
  const host = new URL(config.baseUrl).host;
  const lines = [`${what} will be sent to ${config.provider} at ${host} (model ${config.model}).`];
  if (config.provider === "gemini") {
    lines.push(
      "On Gemini's free tier Google may use it to improve its products, and people may review it;",
      "on the paid tier it does not. Terms: https://ai.google.dev/gemini-api/terms",
    );
  } else if (host === "api.openai.com") {
    lines.push(
      "OpenAI does not train on API data by default and keeps it up to 30 days for abuse monitoring.",
      "Terms: https://platform.openai.com/docs/guides/your-data",
    );
  } else if (isLocal(host)) {
    lines.push("This is a server on your own machine: the text does not leave it.");
  } else {
    lines.push("Check that server's own terms for what it keeps.");
  }
  process.stderr.write(
    `${color ? styleText("yellow", "warning:") : "warning:"} ${lines.join("\n  ")}\n\n`,
  );
}

/** "812 tokens (reported) · estimate 950 · 2 requests, 0 retries · 640 ms" */
export function describeCall(
  result: { usage: EmbeddingUsage | undefined; stats: EmbeddingCallStats },
  ms: number,
): string {
  const tokens = result.usage
    ? `${result.usage.inputTokens} tokens (reported by the provider)`
    : "tokens not reported by the provider";
  return [
    tokens,
    `our estimate ${result.stats.estimatedTokens}`,
    `${result.stats.requests} request${result.stats.requests === 1 ? "" : "s"}, ${result.stats.retries} retries`,
    `${Math.round(ms)} ms`,
  ].join(" · ");
}

/** Runs the call, turning an EmbeddingError into a readable message and exit code 1. */
export async function orFail<T>(promise: Promise<T>): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    if (error instanceof EmbeddingError) {
      fail(
        `Embedding failed (${error.kind}, ${error.temporary ? "temporary: try again later" : "permanent"}):\n  ${error.message}`,
      );
    }
    throw error;
  }
}

export const score = (value: number) => value.toFixed(3).replace(/^0/, "").padStart(6);
