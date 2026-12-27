import { EmbeddingError } from "@pdf-chat/ai-core";
import type { InputFormat } from "./catalog";
import { errorForStatus, isRecord, postJson, retryAfterMs, safeProviderMessage } from "./http";
import type { EmbeddingTransport, TransportRequest, TransportResult } from "./transport";

export interface GeminiOptions {
  apiKey: string;
  model: string;
  dimensions: number;
  /** https://generativelanguage.googleapis.com/v1beta, or a test server. */
  baseUrl: string;
  maxInputTokens: number;
  maxBatchSize: number;
  maxBatchTokens: number;
  inputFormat: InputFormat;
}

/**
 * Gemini API, models.batchEmbedContents: one EmbedContentRequest per text.
 * (Several parts in one request would give ONE aggregated vector with
 * gemini-embedding-2, so each text is its own request.)
 *
 * - The key goes in the x-goog-api-key header, never in the URL.
 * - autoTruncate: false, so an over-long text is refused instead of being
 *   silently cut.
 * - gemini-embedding-2 takes its task as a text prefix (added before this,
 *   by the input format); gemini-embedding-001 takes a taskType.
 * - The response's `embeddings` are "in the same order as provided in the
 *   batch request".
 */
export function createGeminiTransport(options: GeminiOptions): EmbeddingTransport {
  const { apiKey, model, dimensions, inputFormat } = options;
  const provider = "gemini";
  const url = `${options.baseUrl}/models/${encodeURIComponent(model)}:batchEmbedContents`;

  return {
    provider,
    endpoint: new URL(options.baseUrl).host,
    model,
    dimensions,
    maxInputTokens: options.maxInputTokens,
    maxBatchSize: options.maxBatchSize,
    maxBatchTokens: options.maxBatchTokens,
    inputFormat,
    rejectsOverlongInput: true,

    async embed({ texts, kind, signal }: TransportRequest): Promise<TransportResult> {
      const taskType = inputFormat.taskType?.[kind];
      const embedContentConfig = {
        outputDimensionality: dimensions,
        autoTruncate: false,
        ...(taskType && { taskType }),
      };
      const response = await postJson(url, {
        provider,
        signal,
        headers: { "x-goog-api-key": apiKey },
        body: {
          requests: texts.map((text) => ({
            model: `models/${model}`,
            content: { parts: [{ text }] },
            embedContentConfig,
          })),
        },
      });
      if (response.status !== 200) throw geminiError(response, { apiKey, texts });

      const body = response.body;
      if (!isRecord(body) || !Array.isArray(body["embeddings"])) {
        throw new EmbeddingError("invalid_response", "gemini answered without an embeddings list", {
          provider,
          status: response.status,
        });
      }
      const vectors = body["embeddings"].map((item: unknown) =>
        isRecord(item) ? item["values"] : undefined,
      );
      const usage = body["usageMetadata"];
      const inputTokens =
        isRecord(usage) && typeof usage["promptTokenCount"] === "number"
          ? usage["promptTokenCount"]
          : undefined;
      return { vectors, inputTokens };
    },
  };
}

/**
 * Google's error shape: { error: { code, message, status, details: [...] } }.
 *
 * - An invalid key comes back as 400 INVALID_ARGUMENT with an ErrorInfo
 *   reason API_KEY_INVALID, not as 401.
 * - 429 RESOURCE_EXHAUSTED covers both a per-minute rate limit (wait and
 *   retry) and an exhausted daily quota (waiting minutes will not help).
 *   QuotaFailure names the quota: an id containing "PerDay" is the daily one.
 * - RetryInfo.retryDelay ("34s") says how long to wait.
 */
function geminiError(
  response: { status: number; headers: Headers; body: unknown },
  sensitive: { apiKey: string; texts: readonly string[] },
): EmbeddingError {
  const provider = "gemini";
  const error = isRecord(response.body) ? response.body["error"] : undefined;
  const message = safeProviderMessage(isRecord(error) ? error["message"] : undefined, {
    secrets: [sensitive.apiKey],
    texts: sensitive.texts,
  });
  const details = isRecord(error) && Array.isArray(error["details"]) ? error["details"] : [];
  const records = details.filter(isRecord);
  const typed = (suffix: string) =>
    records.filter((d) => typeof d["@type"] === "string" && d["@type"].endsWith(suffix));

  const reasons = typed("google.rpc.ErrorInfo").map((d) => d["reason"]);
  if (reasons.includes("API_KEY_INVALID") || reasons.includes("API_KEY_EXPIRED")) {
    return new EmbeddingError(
      "authentication",
      `gemini refused the API key (HTTP ${response.status})${message ? `: ${message}` : ""}`,
      { provider, status: response.status },
    );
  }

  let retryAfter = retryAfterMs(response.headers);
  for (const info of typed("google.rpc.RetryInfo")) {
    const delay = info["retryDelay"];
    if (typeof delay === "string" && /^\d+(\.\d+)?s$/.test(delay)) {
      retryAfter = Math.ceil(Number(delay.slice(0, -1)) * 1000);
    }
  }

  if (response.status === 429) {
    const quotaIds = typed("google.rpc.QuotaFailure").flatMap((failure) =>
      Array.isArray(failure["violations"])
        ? failure["violations"]
            .filter(isRecord)
            .map((v) => (typeof v["quotaId"] === "string" ? v["quotaId"] : ""))
        : [],
    );
    if (quotaIds.some((id) => /PerDay/i.test(id))) {
      return new EmbeddingError(
        "quota_exhausted",
        `gemini daily quota exhausted (HTTP 429)${message ? `: ${message}` : ""}`,
        { provider, status: 429, retryAfterMs: retryAfter },
      );
    }
  }
  return errorForStatus(response.status, { provider, message, retryAfterMs: retryAfter });
}
