import { LLMError, type AnswerDone } from "@pdf-chat/ai-core";
import { answerRequestSchema, type AnswerDoneEvent, type AnswerErrorEvent } from "@pdf-chat/shared";
import { Router, type Response } from "express";
import type { Logger } from "pino";
import type { Env } from "../../config/env";
import { answerRateLimit } from "../../middleware/rate-limit";
import { currentUserId, requireAuth } from "../../middleware/require-auth";
import type { AccessTokens } from "../auth/access-tokens";
import { answerFailure, type AnswerService } from "./answer.service";

export interface AnswerRouterOptions {
  env: Env;
  answers: AnswerService;
  accessTokens: AccessTokens;
  logger: Logger;
  /** Model name for the done event. */
  model: string | undefined;
  /** A comment line this often keeps idle proxies from closing the stream while the model loads. */
  heartbeatMs?: number;
}

/** One Server-Sent Event. JSON never contains a raw newline, so `data:` is one line. */
function send(res: Response, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function answerRouter({
  env,
  answers,
  accessTokens,
  logger,
  model,
  heartbeatMs = 15_000,
}: AnswerRouterOptions): Router {
  const router = Router();
  router.use(requireAuth(accessTokens));
  router.use((_req, res, next) => {
    // Answers quote the user's documents: never cache them.
    res.set("Cache-Control", "private, no-store");
    next();
  });

  /** POST /api/answer: retrieval, then the model's answer as a stream. See schemas/answer.ts. */
  router.post("/", answerRateLimit(env), async (req, res) => {
    const body = answerRequestSchema.parse(req.body);
    const start = performance.now();
    const cancel = new AbortController();
    const onClose = () => {
      if (!res.writableFinished) cancel.abort();
    };
    res.on("close", onClose);
    const log = logger.child({ route: "answer" });

    let stream;
    try {
      stream = await answers.start(currentUserId(req), body, cancel.signal);
    } catch (error) {
      res.off("close", onClose);
      if (cancel.signal.aborted) return;
      // Before any byte is sent: an ordinary JSON error.
      throw error;
    }

    res.status(200);
    res.set({
      "Content-Type": "text/event-stream; charset=utf-8",
      Connection: "keep-alive",
      // Proxies such as nginx must pass each event on at once.
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    send(res, "sources", stream.sources);
    const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), heartbeatMs);

    let done: AnswerDone | undefined;
    try {
      for await (const event of stream.events) {
        if (cancel.signal.aborted) break;
        if (event.type === "thinking") {
          send(res, "thinking", {});
          continue;
        }
        if (event.type === "text") {
          send(res, "delta", { text: event.text });
          continue;
        }
        done = event;
        const payload: AnswerDoneEvent = {
          outcome: event.outcome,
          citations: event.citations,
          invalidCitations: event.invalidCitations,
          model: model ?? "unknown",
          usage: {
            promptTokens: event.usage.promptTokens ?? null,
            outputTokens: event.usage.outputTokens ?? null,
          },
          timings: {
            retrievalMs: Math.round(stream.retrievalMs),
            firstTokenMs:
              event.timings.firstTokenMs === null
                ? null
                : Math.round(stream.retrievalMs + event.timings.firstTokenMs),
            totalMs: Math.round(performance.now() - start),
          },
        };
        send(res, "done", payload);
      }
    } catch (error) {
      if (!cancel.signal.aborted) {
        if (error instanceof LLMError) {
          const failure = answerFailure(error, model ?? "the model");
          // Never the question or the answer: only what went wrong.
          log[failure.level]({ err: error, kind: error.kind }, "answer: the model failed");
          const payload: AnswerErrorEvent = { code: failure.code, message: failure.message };
          send(res, "error", payload);
        } else {
          log.error({ err: error }, "answer: failed while streaming");
          const payload: AnswerErrorEvent = {
            code: "INTERNAL_ERROR",
            message: "Something went wrong while writing the answer.",
          };
          send(res, "error", payload);
        }
      }
    } finally {
      clearInterval(heartbeat);
      res.off("close", onClose);
      res.end();
    }

    log.info(
      {
        outcome: done?.outcome ?? (cancel.signal.aborted ? "cancelled" : "failed"),
        passages: stream.sources.passages.length,
        citations: done?.citations.length,
        invalidCitations: done?.invalidCitations.length,
        promptTokens: done?.usage.promptTokens,
        outputTokens: done?.usage.outputTokens,
        retrievalMs: Math.round(stream.retrievalMs),
        firstTokenMs:
          done?.timings.firstTokenMs == null ? null : Math.round(done.timings.firstTokenMs),
        totalMs: Math.round(performance.now() - start),
      },
      "answer",
    );
  });

  return router;
}
