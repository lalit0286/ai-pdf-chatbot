import { findCitations } from "@pdf-chat/shared";
import type { CancellationSignal } from "../embeddings/provider";
import {
  LLMError,
  type FinishReason,
  type GenerationUsage,
  type LLMProvider,
} from "../llm/provider";
import {
  buildAnswerMessages,
  NOT_FOUND_ANSWER,
  type PromptPassage,
} from "../prompts/answer-prompt";

/**
 * - answered: the model wrote an answer.
 * - not_found: the model said the passages do not answer the question.
 * - no_passages: nothing relevant was retrieved, so the model was not asked.
 * - cut_off: the answer reached the output limit and stops mid-way.
 */
export type AnswerOutcome = "answered" | "not_found" | "no_passages" | "cut_off";

export interface AnswerDone {
  type: "done";
  outcome: AnswerOutcome;
  /** Passage numbers cited (from 1), in the order first cited. */
  citations: number[];
  /** Cited numbers with no such passage. */
  invalidCitations: number[];
  /** Null when the model was not asked. */
  finishReason: FinishReason | null;
  usage: GenerationUsage;
  /** Milliseconds: until the first text, and until done. Null when the model was not asked. */
  timings: { firstTokenMs: number | null; generationMs: number | null };
}

export type AnswerEvent = { type: "thinking" } | { type: "text"; text: string } | AnswerDone;

export interface AnswerRequest {
  question: string;
  /** Best first: passage n is passages[n - 1]. Empty: the model is not asked. */
  passages: readonly PromptPassage[];
  maxOutputTokens: number;
  signal?: CancellationSignal;
}

/** Whitespace and typographic apostrophes aside, does the answer say "not found"? */
export function isNotFoundAnswer(text: string): boolean {
  const normalize = (value: string) =>
    value
      .replace(/[\u2018\u2019\u02bc]/g, "'")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  const sentence = normalize(NOT_FOUND_ANSWER).replace(/\.$/, "");
  return normalize(text).startsWith(sentence);
}

/**
 * Streams the answer to a question from retrieved passages: text as the
 * model writes it, then one "done" saying how it ended and what it cited.
 * With no passages it answers NOT_FOUND_ANSWER itself, without the model:
 * a model asked with nothing to go on would answer from its own memory.
 *
 * Throws LLMError as the provider does.
 */
export async function* generateAnswer(
  { llm, now = Date.now }: { llm: LLMProvider; now?: () => number },
  request: AnswerRequest,
): AsyncGenerator<AnswerEvent> {
  const noUsage: GenerationUsage = { promptTokens: undefined, outputTokens: undefined };
  if (request.passages.length === 0) {
    yield { type: "text", text: NOT_FOUND_ANSWER };
    yield {
      type: "done",
      outcome: "no_passages",
      citations: [],
      invalidCitations: [],
      finishReason: null,
      usage: noUsage,
      timings: { firstTokenMs: null, generationMs: null },
    };
    return;
  }

  const start = now();
  let firstTokenMs: number | null = null;
  let text = "";
  const messages = buildAnswerMessages(request.question, request.passages);
  for await (const event of llm.generate(messages, {
    maxOutputTokens: request.maxOutputTokens,
    ...(request.signal && { signal: request.signal }),
  })) {
    if (event.type === "thinking") {
      if (firstTokenMs === null) yield event;
      continue;
    }
    if (event.type === "text") {
      if (event.text === "") continue;
      firstTokenMs ??= now() - start;
      text += event.text;
      yield event;
      continue;
    }
    const { cited, invalid } = findCitations(text, request.passages.length);
    const outcome: AnswerOutcome =
      event.finishReason === "length"
        ? "cut_off"
        : isNotFoundAnswer(text)
          ? "not_found"
          : "answered";
    yield {
      type: "done",
      outcome,
      // "Not found" cites nothing, whatever the model added.
      citations: outcome === "not_found" ? [] : cited,
      invalidCitations: invalid,
      finishReason: event.finishReason,
      usage: event.usage,
      timings: { firstTokenMs, generationMs: now() - start },
    };
    return;
  }
  // Providers promise a "done"; an answer must never end silently shorter.
  throw new LLMError("invalid_response", "the model's reply ended without finishing", {
    provider: llm.info.provider,
  });
}
