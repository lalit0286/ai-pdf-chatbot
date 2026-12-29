import { z } from "zod";
import { ERROR_CODES } from "../constants/error-codes";
import { searchRequestSchema, searchResponseSchema } from "./search";

/**
 * POST /api/answer streams Server-Sent Events, in this order:
 *
 *   event: sources   the passages given to the model (a SearchResponse); passage n is passages[n - 1]
 *   event: thinking  the model has started reasoning before it answers (at most once; {})
 *   event: delta     a piece of the answer's text, as it is written (any number)
 *   event: done      how it ended, what it cited, timings
 *   event: error     instead of done, when the model fails after streaming began
 *
 * Failures before the stream starts (validation, sign-in, the embedding
 * model) are ordinary JSON error responses.
 */
export const answerRequestSchema = searchRequestSchema;
export type AnswerRequestBody = z.infer<typeof answerRequestSchema>;

export const answerSourcesEventSchema = searchResponseSchema;
export type AnswerSourcesEvent = z.infer<typeof answerSourcesEventSchema>;

export const answerThinkingEventSchema = z.object({});

export const answerDeltaEventSchema = z.object({ text: z.string() });
export type AnswerDeltaEvent = z.infer<typeof answerDeltaEventSchema>;

/**
 * - answered: the model wrote an answer from the passages.
 * - not_found: the model said the passages don't answer the question.
 * - no_passages: nothing relevant was found, so the model wasn't asked.
 * - cut_off: the answer reached the length limit and stops mid-way.
 */
export const ANSWER_OUTCOMES = ["answered", "not_found", "no_passages", "cut_off"] as const;
export type AnswerOutcomeName = (typeof ANSWER_OUTCOMES)[number];

export const answerDoneEventSchema = z.object({
  outcome: z.enum(ANSWER_OUTCOMES),
  /** Passage numbers cited, from 1, in the order first cited. */
  citations: z.array(z.number().int().positive()),
  /** Numbers the model cited that match no passage. */
  invalidCitations: z.array(z.number().int()),
  model: z.string(),
  usage: z.object({
    promptTokens: z.number().int().nonnegative().nullable(),
    outputTokens: z.number().int().nonnegative().nullable(),
  }),
  timings: z.object({
    retrievalMs: z.number().nonnegative(),
    /** Until the first piece of text; null when the model wasn't asked. */
    firstTokenMs: z.number().nonnegative().nullable(),
    totalMs: z.number().nonnegative(),
  }),
});
export type AnswerDoneEvent = z.infer<typeof answerDoneEventSchema>;

export const answerErrorEventSchema = z.object({
  code: z.enum(ERROR_CODES),
  message: z.string(),
});
export type AnswerErrorEvent = z.infer<typeof answerErrorEventSchema>;
