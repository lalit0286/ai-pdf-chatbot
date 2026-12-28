import { EmbeddingError } from "@pdf-chat/ai-core";
import type { InputFormat } from "./catalog";
import { errorForStatus, isRecord, postJson, safeProviderMessage } from "./http";
import type { EmbeddingTransport, TransportRequest, TransportResult } from "./transport";

export interface OllamaOptions {
  /** The server itself, e.g. http://localhost:11434 (not its /v1 address). */
  baseUrl: string;
  model: string;
  dimensions: number;
  /** Send `dimensions` to shorten the vectors (Matryoshka models only). */
  sendDimensions: boolean;
  /** num_ctx: the context length to load the model with, in tokens. */
  contextLength: number;
  maxInputTokens: number;
  maxBatchSize: number;
  maxBatchTokens: number;
  inputFormat: InputFormat;
}

/**
 * Ollama's own embedding API, POST {baseUrl}/api/embed
 * (https://docs.ollama.com/api/embed, checked 2026-12-28):
 *
 * - `truncate: false`: by default Ollama cuts inputs that exceed the context
 *   window; with false it "returns an error" instead. The OpenAI-compatible
 *   /v1/embeddings has no such switch and cannot set the context length,
 *   which is why this adapter uses the native API.
 * - `options.num_ctx`: the context length, so chunks of CHUNK_SIZE fit.
 *   Ollama's own default context can be smaller than the model's.
 * - `embeddings` come back in input order, already L2-normalized; the
 *   client validates and normalizes them anyway.
 *
 * Errors: a missing model is a 404 "model '…' not found" (seen from Ollama
 * 0.40.26), answered with the exact `ollama pull` to run. A server that is
 * not running is a network error: temporary, so the job retries later.
 */
export function createOllamaTransport(options: OllamaOptions): EmbeddingTransport {
  const { model, dimensions, contextLength } = options;
  const provider = "ollama";
  const url = `${options.baseUrl}/api/embed`;
  const base = new URL(options.baseUrl);

  return {
    provider,
    // Loopback is loopback: 127.0.0.1 and localhost name the same server,
    // so they must give the same embedding space.
    endpoint: `localhost:${base.port || "80"}`,
    model,
    dimensions,
    maxInputTokens: options.maxInputTokens,
    maxBatchSize: options.maxBatchSize,
    maxBatchTokens: options.maxBatchTokens,
    inputFormat: options.inputFormat,
    rejectsOverlongInput: true,

    async embed({ texts, signal }: TransportRequest): Promise<TransportResult> {
      let response;
      try {
        response = await postJson(url, {
          provider,
          signal,
          headers: {},
          body: {
            model,
            input: texts,
            truncate: false,
            options: { num_ctx: contextLength },
            ...(options.sendDimensions && { dimensions }),
          },
        });
      } catch (error) {
        if (error instanceof EmbeddingError && error.kind === "network") {
          throw new EmbeddingError(
            "network",
            `Ollama is not running at ${base.host} (${error.message}). Start the Ollama app or run \`ollama serve\`; ` +
              "documents wait and are retried automatically.",
            { provider, cause: error },
          );
        }
        throw error;
      }
      if (response.status !== 200) throw ollamaError(response, model, texts);

      const body = response.body;
      if (!isRecord(body) || !Array.isArray(body["embeddings"])) {
        throw new EmbeddingError("invalid_response", "ollama answered without an embeddings list", {
          provider,
          status: response.status,
        });
      }
      const count = body["prompt_eval_count"];
      return {
        vectors: body["embeddings"],
        inputTokens: typeof count === "number" ? count : undefined,
      };
    },
  };
}

/** Ollama sends `{ "error": "message" }`. */
function ollamaError(
  response: { status: number; headers: Headers; body: unknown },
  model: string,
  texts: readonly string[],
): EmbeddingError {
  const provider = "ollama";
  const raw = isRecord(response.body) ? response.body["error"] : undefined;
  const message = safeProviderMessage(raw, { secrets: [], texts });
  if (response.status === 404 && !(message !== undefined && /model/i.test(message))) {
    return new EmbeddingError(
      "invalid_request",
      `${provider} has no /api/embed (HTTP 404): is this Ollama, and a version from 2024 or later?`,
      { provider, status: 404 },
    );
  }
  if (message !== undefined && /model .*not found/i.test(message)) {
    return new EmbeddingError(
      "model_not_found",
      `Ollama does not have the model "${model}" on this computer. Download it with: ollama pull ${model}`,
      { provider, status: response.status },
    );
  }
  // With truncate: false an over-long input is an error; Ollama's docs do
  // not give its status, so it is recognized by its message at any status.
  if (message !== undefined && /context length|too long|exceed/i.test(message)) {
    return new EmbeddingError(
      "input_too_long",
      `ollama refused an input longer than the context length (HTTP ${response.status}): ${message}`,
      { provider, status: response.status },
    );
  }
  return errorForStatus(response.status, { provider, message });
}
