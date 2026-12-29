import {
  estimateTokens,
  LLMError,
  type ChatMessage,
  type FinishReason,
  type GenerateOptions,
  type GenerationEvent,
  type LLMProvider,
} from "@pdf-chat/ai-core";
import { isRecord, safeProviderMessage } from "../embeddings/http";

export interface OllamaChatOptions {
  /** The server itself, e.g. http://localhost:11434. */
  baseUrl: string;
  model: string;
  /** num_ctx: prompt and answer together, in tokens. */
  contextLength: number;
  /** Sampling settings sent as options (temperature, top_p, top_k, min_p). */
  sampling: Readonly<Record<string, number>>;
  /** Sent as `think` when defined. Reasoning is never passed on as answer text. */
  think: boolean | undefined;
  /**
   * Fail when nothing arrives for this long: before the first line (which
   * includes loading the model) and between lines. Not a limit on the whole
   * answer, which may take longer.
   */
  idleTimeoutMs: number;
}

const provider = "ollama";

/**
 * Ollama shortens a chat prompt longer than num_ctx without an error
 * (measured on 0.40.26: about 6,000 tokens into num_ctx 2048 came back as
 * prompt_eval_count 1026, done_reason "length"). The estimate before sending
 * should prevent it; if Ollama counted far fewer prompt tokens than
 * estimated, the prompt was cut and the answer is not trusted.
 */
const TRUNCATED_BELOW = 0.5;

/**
 * Ollama's chat API, POST {baseUrl}/api/chat, streamed
 * (https://docs.ollama.com/api/chat, checked 2026-12-28): newline-delimited
 * JSON, one object per line with `message.content`; the last has
 * `done: true`, `done_reason` ("stop", "length"), `prompt_eval_count` and
 * `eval_count`. A reasoning model's reasoning arrives as `message.thinking`. An error in the middle of the stream arrives as a line with
 * an `error` property, and "a stream that ends without `done: true` is
 * incomplete, even with HTTP 200": both become errors here.
 */
export function createOllamaChat(options: OllamaChatOptions): LLMProvider {
  const { model, contextLength } = options;
  const base = new URL(options.baseUrl);
  const url = `${options.baseUrl}/api/chat`;

  return {
    info: { provider, endpoint: `localhost:${base.port || "80"}`, model, contextLength },

    async *generate(
      messages: readonly ChatMessage[],
      { maxOutputTokens, signal }: GenerateOptions,
    ) {
      // The local estimate first: Ollama silently shortens a chat prompt
      // longer than the context (see TRUNCATED_BELOW).
      const estimated = messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);
      if (estimated + maxOutputTokens > contextLength) {
        throw new LLMError(
          "context_overflow",
          `the prompt (about ${estimated} tokens) and the answer (${maxOutputTokens}) do not fit the context of ${contextLength}`,
          { provider },
        );
      }

      const controller = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      const idle = () => {
        clearTimeout(timer);
        timer = setTimeout(
          () =>
            controller.abort(
              new LLMError("timeout", `Ollama sent nothing for ${options.idleTimeoutMs / 1000} s`, {
                provider,
              }),
            ),
          options.idleTimeoutMs,
        );
      };
      const cancel = () =>
        controller.abort(new LLMError("cancelled", "the answer was cancelled", { provider }));
      if (signal?.aborted) cancel();
      signal?.addEventListener("abort", cancel, { once: true });
      const texts = messages.map((m) => m.content);

      try {
        idle();
        let response: Response;
        try {
          response = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model,
              messages,
              stream: true,
              ...(options.think !== undefined && { think: options.think }),
              options: {
                num_ctx: contextLength,
                num_predict: maxOutputTokens,
                ...options.sampling,
              },
            }),
            signal: controller.signal,
            redirect: "error",
          });
        } catch (error) {
          throw failure(error, controller.signal, base.host);
        }
        if (response.status !== 200) {
          throw statusError(response.status, await response.text().catch(() => ""), model, texts);
        }
        if (!response.body) {
          throw new LLMError("invalid_response", "Ollama answered without a body", { provider });
        }

        const decoder = new TextDecoder();
        let buffered = "";
        let thinking = false;
        const check = (event: GenerationEvent | "thinking" | undefined) => {
          if (event === "thinking") {
            if (thinking) return undefined;
            thinking = true;
            return { type: "thinking" } as const;
          }
          if (event?.type === "done") {
            const counted = event.usage.promptTokens;
            if (counted !== undefined && counted < estimated * TRUNCATED_BELOW) {
              throw new LLMError(
                "context_overflow",
                `Ollama read ${counted} prompt tokens of about ${estimated}: it shortened the prompt`,
                { provider },
              );
            }
          }
          return event;
        };
        try {
          for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
            idle();
            buffered += decoder.decode(chunk, { stream: true });
            let newline: number;
            while ((newline = buffered.indexOf("\n")) >= 0) {
              const line = buffered.slice(0, newline).trim();
              buffered = buffered.slice(newline + 1);
              if (!line) continue;
              const event = check(parseLine(line, texts));
              if (event) yield event;
              if (event?.type === "done") return;
            }
          }
        } catch (error) {
          if (error instanceof LLMError) throw error;
          throw failure(error, controller.signal, base.host);
        }
        const rest = buffered.trim();
        const last = rest ? check(parseLine(rest, texts)) : undefined;
        if (last) yield last;
        if (last?.type === "done") return;
        throw new LLMError("invalid_response", "Ollama's stream ended before the answer finished", {
          provider,
        });
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        // Leaving early (the user stopped) closes the connection: Ollama stops generating.
        controller.abort();
      }
    },
  };
}

/** One line of the stream: text, reasoning, the end, or an error. */
function parseLine(
  line: string,
  texts: readonly string[],
): GenerationEvent | "thinking" | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new LLMError("invalid_response", "Ollama sent a line that is not JSON", { provider });
  }
  if (!isRecord(value)) {
    throw new LLMError("invalid_response", "Ollama sent a line that is not an object", {
      provider,
    });
  }
  if (value["error"] !== undefined) {
    const message = safeProviderMessage(value["error"], { secrets: [], texts });
    throw new LLMError(
      "server_error",
      `Ollama failed while answering${message ? `: ${message}` : ""}`,
      {
        provider,
      },
    );
  }
  const message = value["message"];
  const content =
    isRecord(message) && typeof message["content"] === "string" ? message["content"] : "";
  if (value["done"] === true) {
    const reason = value["done_reason"];
    const finishReason: FinishReason = reason === "length" ? "length" : "stop";
    const count = (key: string) => {
      const n = value[key];
      return typeof n === "number" ? n : undefined;
    };
    return {
      type: "done",
      finishReason,
      usage: { promptTokens: count("prompt_eval_count"), outputTokens: count("eval_count") },
    };
  }
  if (content) return { type: "text", text: content };
  const reasoning = isRecord(message) ? message["thinking"] : undefined;
  return typeof reasoning === "string" && reasoning !== "" ? "thinking" : undefined;
}

/** Why fetch or the stream failed: our timeout, our cancellation, or the network. */
function failure(error: unknown, signal: AbortSignal, host: string): LLMError {
  if (signal.aborted && signal.reason instanceof LLMError) return signal.reason;
  const cause = error instanceof Error ? error.cause : undefined;
  const code =
    cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string"
      ? ` (${cause.code})`
      : "";
  return new LLMError(
    "network",
    `Ollama is not running at ${host}${code}. Start the Ollama app or run \`ollama serve\`.`,
    { provider, cause: error },
  );
}

/** A non-200 answer: Ollama sends `{ "error": "message" }`. */
function statusError(
  status: number,
  body: string,
  model: string,
  texts: readonly string[],
): LLMError {
  let raw: unknown;
  try {
    const parsed: unknown = JSON.parse(body);
    raw = isRecord(parsed) ? parsed["error"] : undefined;
  } catch {
    raw = undefined;
  }
  const message = safeProviderMessage(raw, { secrets: [], texts });
  const suffix = message ? `: ${message}` : "";
  if (message !== undefined && /model .*not found/i.test(message)) {
    return new LLMError(
      "model_not_found",
      `Ollama does not have the model "${model}" on this computer. Download it with: ollama pull ${model}`,
      { provider, status },
    );
  }
  if (message !== undefined && /context length|too long|exceed/i.test(message)) {
    return new LLMError(
      "context_overflow",
      `Ollama refused a prompt longer than the context${suffix}`,
      {
        provider,
        status,
      },
    );
  }
  if (status >= 500) {
    return new LLMError("server_error", `Ollama failed (HTTP ${status})${suffix}`, {
      provider,
      status,
    });
  }
  return new LLMError("invalid_request", `Ollama rejected the request (HTTP ${status})${suffix}`, {
    provider,
    status,
  });
}
