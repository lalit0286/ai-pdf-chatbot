import type { CancellationSignal } from "../embeddings/provider";

/**
 * The language-model interface. apps/api implements it (Ollama on this
 * computer, a fake for tests); everything else depends only on this.
 */

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LLMModelInfo {
  /** "ollama", "fake". */
  provider: string;
  /** Where the text goes: "localhost:11434". */
  endpoint: string;
  model: string;
  /** Tokens of prompt and answer together that the model is run with. */
  contextLength: number;
}

export interface GenerateOptions {
  /**
   * Most tokens to write, reasoning included. The answer stops there with
   * finishReason "length".
   */
  maxOutputTokens: number;
  /** Aborting stops the generation and the request behind it. */
  signal?: CancellationSignal;
}

/** Why the model stopped. */
export type FinishReason =
  /** It finished its answer. */
  | "stop"
  /** It reached maxOutputTokens (or the context) mid-answer: the answer is cut off. */
  | "length";

export interface GenerationUsage {
  /** As the model counted them; undefined when it did not say. */
  promptTokens: number | undefined;
  outputTokens: number | undefined;
}

/**
 * What generate() yields: pieces of the answer as they are written, then
 * exactly one "done". "thinking" says, at most once, that the model has
 * started reasoning before it answers; the reasoning itself is not passed on
 * (it is not the answer, and it may restate the passages at length).
 */
export type GenerationEvent =
  | { type: "thinking" }
  | { type: "text"; text: string }
  | { type: "done"; finishReason: FinishReason; usage: GenerationUsage };

export interface LLMProvider {
  readonly info: LLMModelInfo;
  /**
   * Streams the model's reply to the messages. Throws LLMError, before the
   * first event or between events; a stream that ends without "done" is an
   * error, never a silently shorter answer.
   */
  generate(
    messages: readonly ChatMessage[],
    options: GenerateOptions,
  ): AsyncIterable<GenerationEvent>;
}

/**
 * Every way a generation can fail.
 *
 * | kind             | temporary | meaning                                                   |
 * | ---------------- | --------- | --------------------------------------------------------- |
 * | network          | yes       | the server cannot be reached (Ollama not running)          |
 * | timeout          | yes       | nothing arrived for too long                               |
 * | server_error     | yes       | 5xx, or an error in the middle of the stream               |
 * | cancelled        | yes       | our own signal aborted it (the user left)                  |
 * | model_not_found  | no        | the model is not downloaded                                |
 * | context_overflow | no        | the prompt does not fit the context                        |
 * | invalid_request  | no        | the server refused the request                             |
 * | invalid_response | no        | a malformed line, or the stream ended without finishing    |
 *
 * Messages never contain the prompt or the answer.
 */
export type LLMErrorKind =
  | "network"
  | "timeout"
  | "server_error"
  | "cancelled"
  | "model_not_found"
  | "context_overflow"
  | "invalid_request"
  | "invalid_response";

const TEMPORARY: ReadonlySet<LLMErrorKind> = new Set([
  "network",
  "timeout",
  "server_error",
  "cancelled",
]);

export class LLMError extends Error {
  readonly temporary: boolean;
  constructor(
    readonly kind: LLMErrorKind,
    message: string,
    readonly details: { provider?: string; status?: number; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = "LLMError";
    this.temporary = TEMPORARY.has(kind);
  }
}
