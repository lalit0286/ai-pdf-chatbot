import { setTimeout as delay } from "node:timers/promises";
import {
  embeddingSpaceId,
  EmbeddingError,
  estimateTokens,
  planBatches,
  validateEmbeddings,
  type CancellationSignal,
  type DocumentEmbeddings,
  type EmbeddingModelInfo,
  type EmbeddingProvider,
  type EmbeddingUsage,
  type EmbedOptions,
  type QueryEmbedding,
} from "@pdf-chat/ai-core";
import type { Logger } from "pino";
import type { InputKind } from "./catalog";
import { abortError } from "./http";
import type { EmbeddingTransport } from "./transport";

export interface EmbeddingClientSettings {
  /** Most texts per request; at most the model's own limit. */
  batchSize: number;
  /** Requests in flight at once, across all calls on this provider. */
  concurrency: number;
  /** Per request, retries each get their own. */
  timeoutMs: number;
  /** Retries after the first request, for rate limits and 5xx only. */
  maxRetries: number;
}

export interface EmbeddingClientDeps {
  logger: Logger;
  /** Replaceable in tests. Must reject when the signal aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** 0 ≤ x < 1. Replaceable in tests. */
  random?: () => number;
}

export const RETRY_POLICY = {
  /** First backoff; doubles per retry. */
  baseDelayMs: 500,
  maxDelayMs: 30_000,
  /** A Retry-After longer than this fails now, as temporary: the job system retries later. */
  maxRetryAfterMs: 60_000,
} as const;

/**
 * Share of the model's input limit our token estimate may use. Gemini is
 * told to reject over-long input (autoTruncate: false), so a low estimate
 * only means a clear error from the server. Elsewhere a low estimate could
 * mean silent truncation, so the margin is wider.
 */
export function safetyMargin(rejectsOverlongInput: boolean): number {
  return rejectsOverlongInput ? 0.1 : 0.2;
}

export function inputTokenBudget(maxInputTokens: number, rejectsOverlongInput: boolean): number {
  return Math.floor(maxInputTokens * (1 - safetyMargin(rejectsOverlongInput)));
}

interface BatchResult {
  vectors: number[][];
  inputTokens: number | undefined;
  requests: number;
  retries: number;
}

/**
 * Wraps one provider's transport with everything that is the same for all
 * providers:
 *
 * 1. checks every text before sending anything: not empty, and within the
 *    model's input limit by our token estimate with a safety margin. An
 *    over-long text fails with input_too_long, and no request is made;
 * 2. splits texts into batches by count and by tokens;
 * 3. runs at most `concurrency` requests at once;
 * 4. times out each request, and retries rate limits and 5xx with
 *    exponential backoff and jitter, or exactly as long as Retry-After asks;
 * 5. validates every response (count, order, dimensions, finite numbers)
 *    and L2-normalizes the vectors;
 * 6. logs provider, model, batch size, tokens, latency and retries, never
 *    text, vectors or keys.
 */
export function createEmbeddingClient(
  transport: EmbeddingTransport,
  settings: EmbeddingClientSettings,
  deps: EmbeddingClientDeps,
): EmbeddingProvider {
  const sleep = deps.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
  const random = deps.random ?? Math.random;
  const { provider, model, dimensions } = transport;
  const log = deps.logger.child({ component: "embeddings", provider, model });
  const margin = safetyMargin(transport.rejectsOverlongInput);
  const inputBudget = inputTokenBudget(transport.maxInputTokens, transport.rejectsOverlongInput);
  const limits = {
    maxItems: Math.min(settings.batchSize, transport.maxBatchSize),
    maxTokens: Math.floor(transport.maxBatchTokens * (1 - margin)),
  };
  const limit = createLimiter(settings.concurrency);

  const info: EmbeddingModelInfo = {
    provider,
    endpoint: transport.endpoint,
    model,
    dimensions,
    maxInputTokens: transport.maxInputTokens,
    maxBatchSize: limits.maxItems,
    maxBatchTokens: transport.maxBatchTokens,
    inputFormat: transport.inputFormat.id,
    tokenCounting: "estimate",
  };

  /** Formats and measures every text, failing before any request if one cannot be sent. */
  function prepare(texts: readonly string[], kind: InputKind) {
    if (!Array.isArray(texts)) {
      throw new EmbeddingError("invalid_request", "texts must be a list", { provider });
    }
    const formatted: string[] = [];
    const tokens: number[] = [];
    texts.forEach((text: unknown, i) => {
      if (typeof text !== "string" || text.trim() === "") {
        throw new EmbeddingError("invalid_request", `text ${i} is empty; nothing was sent`, {
          provider,
          inputIndex: i,
        });
      }
      const input = transport.inputFormat.format(text, kind);
      const count = estimateTokens(input);
      if (count > inputBudget) {
        throw new EmbeddingError(
          "input_too_long",
          `text ${i} is about ${count} tokens (estimated) but ${model} accepts ${transport.maxInputTokens}; ` +
            `with a ${margin * 100}% margin for the estimate the limit is ${inputBudget}. ` +
            "Nothing was sent: use smaller chunks rather than let the provider truncate it.",
          { provider, inputIndex: i },
        );
      }
      formatted.push(input);
      tokens.push(count);
    });
    return { formatted, tokens };
  }

  async function embedBatch(
    texts: string[],
    estimatedTokens: number,
    kind: InputKind,
    signal: AbortSignal,
  ): Promise<BatchResult> {
    const base = { kind, batchSize: texts.length, estimatedTokens };
    for (let retries = 0; ; retries++) {
      if (signal.aborted) throw abortError(signal, provider);
      const started = performance.now();
      const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(settings.timeoutMs)]);
      try {
        const result = await transport.embed({ texts, kind, signal: attemptSignal });
        const vectors = validateEmbeddings(result.vectors, {
          count: texts.length,
          dimensions,
          provider,
        });
        const latencyMs = Math.round(performance.now() - started);
        log.info(
          { ...base, inputTokens: result.inputTokens, latencyMs, retries },
          "embedding batch done",
        );
        if (result.inputTokens !== undefined && result.inputTokens > estimatedTokens) {
          log.info(
            { ...base, inputTokens: result.inputTokens },
            "token estimate was below the provider's count; the safety margin absorbed it",
          );
        }
        return { vectors, inputTokens: result.inputTokens, requests: retries + 1, retries };
      } catch (caught) {
        const latencyMs = Math.round(performance.now() - started);
        // A transport that ignores the signal and throws something else:
        // the abort still decides what happened.
        const error =
          caught instanceof EmbeddingError
            ? caught
            : attemptSignal.aborted
              ? abortError(attemptSignal, provider)
              : undefined;
        if (!error) throw caught;
        const failed = { ...base, error: error.kind, status: error.status, latencyMs, retries };

        const retryable = error.kind === "rate_limited" || error.kind === "server_error";
        if (!retryable || retries >= settings.maxRetries || signal.aborted) {
          if (error.kind !== "cancelled") log.warn(failed, "embedding batch failed");
          throw error.with({ attempts: retries + 1 });
        }
        const wait = retryDelay(retries, error.retryAfterMs, random);
        if (wait === undefined) {
          log.warn({ ...failed, retryAfterMs: error.retryAfterMs }, "retry-after too long");
          throw error.with({ attempts: retries + 1 });
        }
        log.warn({ ...failed, delayMs: wait }, "embedding batch failed, will retry");
        try {
          await sleep(wait, signal);
        } catch {
          throw abortError(signal, provider);
        }
      }
    }
  }

  async function run(
    texts: readonly string[],
    kind: InputKind,
    options: EmbedOptions | undefined,
  ): Promise<DocumentEmbeddings> {
    const { formatted, tokens } = prepare(texts, kind);
    const estimatedTokens = tokens.reduce((a, b) => a + b, 0);
    if (formatted.length === 0) {
      return {
        vectors: [],
        usage: { inputTokens: 0 },
        stats: { requests: 0, retries: 0, estimatedTokens },
      };
    }
    const plan = planBatches(tokens, limits);

    // One failed batch cancels the others: the call fails as a whole.
    const controller = new AbortController();
    const unlink = link(options?.signal, controller);
    let firstError: Error | undefined;
    try {
      if (controller.signal.aborted) throw abortError(controller.signal, provider);
      const results = await Promise.all(
        plan.map((indexes) =>
          limit(async () => {
            const batchTokens = indexes.reduce((sum, i) => sum + (tokens[i] as number), 0);
            return embedBatch(
              indexes.map((i) => formatted[i] as string),
              batchTokens,
              kind,
              controller.signal,
            );
          }, controller.signal).catch((caught: unknown) => {
            // A batch still waiting for a slot sees the raw abort reason.
            const error =
              caught instanceof EmbeddingError || !controller.signal.aborted
                ? caught instanceof Error
                  ? caught
                  : new Error("embedding batch failed", { cause: caught })
                : abortError(controller.signal, provider);
            if (firstError === undefined) {
              firstError = error;
              controller.abort(error);
            }
            return undefined;
          }),
        ),
      );
      if (firstError !== undefined) throw firstError;
      const done = results as BatchResult[];
      const reported = done.every((r) => r.inputTokens !== undefined);
      const usage: EmbeddingUsage | undefined = reported
        ? { inputTokens: done.reduce((sum, r) => sum + (r.inputTokens as number), 0) }
        : undefined;
      return {
        // Batches are consecutive runs in order, so concatenation restores it.
        vectors: done.flatMap((r) => r.vectors),
        usage,
        stats: {
          requests: done.reduce((sum, r) => sum + r.requests, 0),
          retries: done.reduce((sum, r) => sum + r.retries, 0),
          estimatedTokens,
        },
      };
    } finally {
      unlink();
    }
  }

  return {
    info,
    spaceId: embeddingSpaceId(info),
    embedDocuments: (texts, options) => run(texts, "document", options),
    async embedQuery(text, options): Promise<QueryEmbedding> {
      const result = await run([text], "query", options);
      return { vector: result.vectors[0] as number[], usage: result.usage, stats: result.stats };
    },
  };
}

/**
 * Exponential backoff with jitter: retry n waits between half and all of
 * min(max, base·2ⁿ), so workers that failed together do not retry together.
 * A Retry-After is honoured as given, plus up to 10% (at most 1 s) of jitter;
 * undefined if it is longer than we are willing to wait.
 */
export function retryDelay(
  retries: number,
  retryAfter: number | undefined,
  random: () => number,
): number | undefined {
  if (retryAfter !== undefined) {
    if (retryAfter > RETRY_POLICY.maxRetryAfterMs) return undefined;
    return Math.round(retryAfter + random() * Math.min(1000, retryAfter * 0.1));
  }
  const cap = Math.min(RETRY_POLICY.maxDelayMs, RETRY_POLICY.baseDelayMs * 2 ** retries);
  return Math.round(cap / 2 + (random() * cap) / 2);
}

/** Aborts `controller` when `signal` does. Returns the function that unlinks them. */
function link(signal: CancellationSignal | undefined, controller: AbortController): () => void {
  if (!signal) return () => {};
  if (signal.aborted) {
    controller.abort(signal.reason);
    return () => {};
  }
  const onAbort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

/** At most `max` tasks at once; waiting tasks leave the queue when the signal aborts. */
function createLimiter(max: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async function limit<T>(task: () => Promise<T>, signal: AbortSignal): Promise<T> {
    if (active >= max) {
      await new Promise<void>((resolve, reject) => {
        const start = () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          waiting.splice(waiting.indexOf(start), 1);
          reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
        };
        waiting.push(start);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
    active++;
    try {
      return await task();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}
