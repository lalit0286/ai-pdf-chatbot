import {
  answerDeltaEventSchema,
  answerDoneEventSchema,
  answerErrorEventSchema,
  answerSourcesEventSchema,
  type AnswerDoneEvent,
  type AnswerErrorEvent,
  type AnswerRequestBody,
  type AnswerSourcesEvent,
} from "@pdf-chat/shared";
import { apiStream } from "@/lib/api-client";
import { jsonBody } from "@/lib/http";
import { readSse } from "@/lib/sse";

export interface AnswerHandlers {
  onSources(sources: AnswerSourcesEvent): void;
  onThinking(): void;
  onDelta(text: string): void;
  onDone(done: AnswerDoneEvent): void;
  onError(error: AnswerErrorEvent): void;
}

/**
 * Asks POST /api/answer and delivers its events as they arrive. Resolves
 * when the stream ends. Errors before the stream starts (sign-in, the
 * embedding model, validation) reject as ApiError; the model's failures
 * after that arrive through onError. Aborting the signal stops the answer
 * on the server too.
 */
export async function streamAnswer(
  body: AnswerRequestBody,
  handlers: AnswerHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const res = await apiStream("/api/answer", { ...jsonBody(body), signal });
  if (!res.body) throw new Error("The answer arrived without a body.");
  let finished = false;
  await readSse(res.body, ({ event, data }) => {
    const value: unknown = JSON.parse(data);
    if (event === "sources") handlers.onSources(answerSourcesEventSchema.parse(value));
    else if (event === "thinking") handlers.onThinking();
    else if (event === "delta") handlers.onDelta(answerDeltaEventSchema.parse(value).text);
    else if (event === "done") {
      finished = true;
      handlers.onDone(answerDoneEventSchema.parse(value));
    } else if (event === "error") {
      finished = true;
      handlers.onError(answerErrorEventSchema.parse(value));
    }
  });
  if (!finished && !signal?.aborted) {
    handlers.onError({
      code: "SERVICE_UNAVAILABLE",
      message: "The connection closed before the answer finished. Try again.",
    });
  }
}
