import {
  generateAnswer,
  passageTokenBudget,
  type LLMError,
  type AnswerEvent,
  type CancellationSignal,
  type LLMProvider,
} from "@pdf-chat/ai-core";
import type { AnswerRequestBody, ErrorCode, SearchResponse } from "@pdf-chat/shared";
import { AppError } from "../../utils/app-error";
import type { SearchService } from "../search/search.service";

export interface AnswerSettings {
  maxOutputTokens: number;
  /** Chunks fetched per question (RETRIEVAL_TOP_K): each passage adds framing to the prompt. */
  topK: number;
  /** How much the local token estimate may undercount the model's: see passageTokenBudget. */
  estimateMargin: number;
}

/**
 * Measured with `pnpm answer:evaluate` (README "Answers"): the local estimate
 * against qwen3:4b's own count of the same prompts. Kept generous.
 */
export const DEFAULT_ESTIMATE_MARGIN = 0.25;

export interface AnswerServiceDependencies {
  search: SearchService;
  /** Undefined when answers are off (LLM_PROVIDER=none): answering answers 503. */
  llm: LLMProvider | undefined;
  settings: AnswerSettings;
  now?: () => number;
}

export interface AnswerStream {
  /** The passages given to the model, numbered from 1 in this order. */
  sources: SearchResponse;
  retrievalMs: number;
  /** The answer, streamed: text pieces then one "done". Throws LLMError. */
  events: AsyncIterable<AnswerEvent>;
}

export interface AnswerService {
  /**
   * Retrieves the passages, then returns the answer's stream. Throws
   * AppError before anything is streamed (the same as search); the model's
   * own failures surface while iterating `events`.
   */
  start(
    userId: string,
    request: AnswerRequestBody,
    signal?: CancellationSignal,
  ): Promise<AnswerStream>;
}

export const ANSWER_MESSAGES = {
  off: "Answers are off: no answer model is configured on the server (LLM_PROVIDER=none).",
  ollamaDown:
    "Ollama isn't running on this computer, so the answer can't be written. Start the Ollama app (or run `ollama serve`), then try again.",
  timeout:
    "The answer model didn't respond in time. It may still be loading: try again in a moment.",
  failed: "The answer model failed while writing. Try again.",
  tooLong:
    "The question and passages don't fit the answer model's context. Ask a shorter question, or raise LLM_CONTEXT_LENGTH.",
  misconfigured:
    "The answer couldn't be written because of a problem with the answer model. The server log has the details.",
} as const;

export const answerModelMissingMessage = (model: string) =>
  `The answer model isn't downloaded. Run "ollama pull ${model}" on this computer, then try again.`;

/** What the user sees when the model fails, and how loudly to log it. */
export function answerFailure(
  error: LLMError,
  model: string,
): { code: ErrorCode; message: string; level: "warn" | "error" } {
  switch (error.kind) {
    case "network":
      return { code: "SERVICE_UNAVAILABLE", message: ANSWER_MESSAGES.ollamaDown, level: "warn" };
    case "timeout":
      return { code: "SERVICE_UNAVAILABLE", message: ANSWER_MESSAGES.timeout, level: "warn" };
    case "server_error":
      return { code: "SERVICE_UNAVAILABLE", message: ANSWER_MESSAGES.failed, level: "warn" };
    case "model_not_found":
      return {
        code: "SERVICE_UNAVAILABLE",
        message: answerModelMissingMessage(model),
        level: "error",
      };
    case "context_overflow":
      return { code: "BAD_REQUEST", message: ANSWER_MESSAGES.tooLong, level: "warn" };
    default:
      return { code: "INTERNAL_ERROR", message: ANSWER_MESSAGES.misconfigured, level: "error" };
  }
}

export function createAnswerService({
  search,
  llm,
  settings,
  now = () => performance.now(),
}: AnswerServiceDependencies): AnswerService {
  return {
    async start(userId, request, signal) {
      if (!llm) throw new AppError("SERVICE_UNAVAILABLE", ANSWER_MESSAGES.off);
      const start = now();
      // As many passages as the model's context leaves room for, at most
      // RETRIEVAL_MAX_CONTEXT_TOKENS.
      const budget = passageTokenBudget({
        contextLength: llm.info.contextLength,
        maxOutputTokens: settings.maxOutputTokens,
        question: request.question,
        maxPassages: request.topK ?? settings.topK,
        estimateMargin: settings.estimateMargin,
      });
      if (budget < 1) throw new AppError("BAD_REQUEST", ANSWER_MESSAGES.tooLong);
      const sources = await search.search(userId, request, {
        maxContextTokens: budget,
        ...(signal && { signal }),
      });
      const retrievalMs = now() - start;
      return {
        sources,
        retrievalMs,
        events: generateAnswer(
          { llm, now },
          {
            question: request.question,
            passages: sources.passages,
            maxOutputTokens: settings.maxOutputTokens,
            ...(signal && { signal }),
          },
        ),
      };
    },
  };
}
