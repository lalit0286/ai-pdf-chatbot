import { EmbeddingError } from "@pdf-chat/ai-core";
import type { InputFormat } from "./catalog";
import { errorForStatus, isRecord, postJson, retryAfterMs, safeProviderMessage } from "./http";
import type { EmbeddingTransport, TransportRequest, TransportResult } from "./transport";

export interface OpenAICompatibleOptions {
  /** OpenAI's https://api.openai.com/v1, or e.g. Ollama's http://localhost:11434/v1. */
  baseUrl: string;
  /** Optional: Ollama needs none. */
  apiKey: string | undefined;
  model: string;
  dimensions: number;
  /** Send `dimensions` to shorten the vectors (only for models that support it). */
  sendDimensions: boolean;
  maxInputTokens: number;
  maxBatchSize: number;
  maxBatchTokens: number;
  inputFormat: InputFormat;
}

/**
 * POST {baseUrl}/embeddings, the OpenAI API that OpenAI, Ollama, LM Studio,
 * vLLM and others implement.
 *
 * OpenAI does not promise that `data` comes back in input order: each item
 * has an `index` into the request's list, which is used to put it back.
 *
 * There is no portable "do not truncate" switch: Ollama's own API truncates
 * by default, and its /v1 endpoint does not document what it does. So the
 * client's length check, with its wider margin, is what keeps texts whole.
 */
export function createOpenAICompatibleTransport(
  options: OpenAICompatibleOptions,
): EmbeddingTransport {
  const { apiKey, model, dimensions } = options;
  const provider = "openai-compatible";
  const url = `${options.baseUrl}/embeddings`;

  return {
    provider,
    endpoint: new URL(options.baseUrl).host,
    model,
    dimensions,
    maxInputTokens: options.maxInputTokens,
    maxBatchSize: options.maxBatchSize,
    maxBatchTokens: options.maxBatchTokens,
    inputFormat: options.inputFormat,
    rejectsOverlongInput: false,

    async embed({ texts, signal }: TransportRequest): Promise<TransportResult> {
      const response = await postJson(url, {
        provider,
        signal,
        headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
        body: {
          model,
          input: texts,
          encoding_format: "float",
          ...(options.sendDimensions && { dimensions }),
        },
      });
      if (response.status !== 200) throw openAIError(response, { apiKey, texts });

      const body = response.body;
      if (!isRecord(body) || !Array.isArray(body["data"])) {
        throw new EmbeddingError("invalid_response", "the server answered without a data list", {
          provider,
          status: response.status,
        });
      }
      const usage = body["usage"];
      const inputTokens =
        isRecord(usage) && typeof usage["prompt_tokens"] === "number"
          ? usage["prompt_tokens"]
          : undefined;
      return { vectors: inOrder(body["data"], texts.length), inputTokens };
    },
  };
}

/**
 * Puts `data` back in request order by each item's `index`. Every index from
 * 0 to count - 1 must appear exactly once. A server that sends no indexes at
 * all is taken to answer in order (some compatible servers do).
 */
function inOrder(data: unknown[], count: number): unknown[] {
  const fail = (message: string) =>
    new EmbeddingError("invalid_response", message, { provider: "openai-compatible" });
  const items = data.map((item) => (isRecord(item) ? item : {}));
  const indexes = items.map((item) => item["index"]);
  if (indexes.every((index) => index === undefined)) return items.map((item) => item["embedding"]);
  if (data.length !== count) throw fail(`expected ${count} embeddings, got ${data.length}`);

  const ordered: unknown[] = new Array<unknown>(count);
  const seen = new Set<number>();
  items.forEach((item, position) => {
    const index = indexes[position];
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= count) {
      throw fail(`embedding at position ${position} has an invalid index`);
    }
    if (seen.has(index)) throw fail(`index ${index} appears twice`);
    seen.add(index);
    ordered[index] = item["embedding"];
  });
  return ordered;
}

/** OpenAI billing errors arrive as 429 too: they must not be retried. */
const QUOTA_CODES = new Set([
  "insufficient_quota",
  "billing_hard_limit_reached",
  "credit_balance_exhausted",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "api_key_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
]);

function openAIError(
  response: { status: number; headers: Headers; body: unknown },
  sensitive: { apiKey: string | undefined; texts: readonly string[] },
): EmbeddingError {
  const provider = "openai-compatible";
  const error = isRecord(response.body) ? response.body["error"] : undefined;
  // Ollama sends { error: "message" }, OpenAI { error: { message, type, code } }.
  const rawMessage = isRecord(error) ? error["message"] : error;
  const message = safeProviderMessage(rawMessage, {
    secrets: [sensitive.apiKey],
    texts: sensitive.texts,
  });
  const codes = isRecord(error) ? [error["code"], error["type"]] : [];
  const retryAfter = retryAfterMs(response.headers);

  if (response.status === 429 && codes.some((c) => typeof c === "string" && QUOTA_CODES.has(c))) {
    return new EmbeddingError(
      "quota_exhausted",
      `${provider}: quota or billing limit reached (HTTP 429)${message ? `: ${message}` : ""}`,
      { provider, status: 429 },
    );
  }
  if (codes.includes("context_length_exceeded")) {
    return new EmbeddingError(
      "input_too_long",
      `${provider} says the input is too long (HTTP ${response.status})${message ? `: ${message}` : ""}`,
      { provider, status: response.status },
    );
  }
  return errorForStatus(response.status, { provider, message, retryAfterMs: retryAfter });
}
