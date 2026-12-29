import {
  LLMError,
  NOT_FOUND_ANSWER,
  type ChatMessage,
  type GenerateOptions,
  type LLMProvider,
} from "@pdf-chat/ai-core";

/** Words too common to count as a match. */
const COMMON = new Set(
  "a an and are as at be by can do does for from how i in is it its may my of on or the this to was what when where which who why will with you your".split(
    " ",
  ),
);
const words = (text: string) =>
  new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !COMMON.has(w)));

/**
 * FOR AUTOMATED TESTS ONLY. IT DOES NOT UNDERSTAND ANYTHING.
 *
 * Reads the passages out of the answer prompt, picks the one sharing the
 * most words with the question, and "answers" with its first sentence and
 * its citation, word by word, like a stream. With no shared word it gives
 * the not-found sentence. Deterministic and offline: enough to test the
 * plumbing (streaming, citations, cancellation), never real answers.
 * Configuration refuses it unless NODE_ENV=test.
 */
export function createFakeLLM({
  delayMs = 0,
  contextLength = 8192,
  thinks = true,
}: {
  delayMs?: number;
  contextLength?: number;
  /** Say "thinking" first, as qwen3:4b does. */
  thinks?: boolean;
} = {}): LLMProvider {
  return {
    info: { provider: "fake", endpoint: "local", model: "fake-llm", contextLength },
    async *generate(
      messages: readonly ChatMessage[],
      { maxOutputTokens, signal }: GenerateOptions,
    ) {
      const prompt = messages.find((m) => m.role === "user")?.content ?? "";
      const question = prompt.split("\nQuestion: ").at(-1) ?? "";
      const passages = [
        ...prompt.matchAll(/<passage number="(\d+)"[^>]*>\n([\s\S]*?)\n<\/passage>/g),
      ];
      const asked = words(question);
      let best: { n: string; text: string; shared: number } | undefined;
      for (const [, n = "", text = ""] of passages) {
        const shared = [...words(text)].filter((w) => asked.has(w)).length;
        if (shared > 0 && (!best || shared > best.shared)) best = { n, text, shared };
      }
      const answer = best
        ? `${(best.text.split(/(?<=[.!?])\s/)[0] ?? best.text).trim()} [${best.n}]`
        : NOT_FOUND_ANSWER;

      if (thinks) yield { type: "thinking" } as const;
      const pieces = answer.split(/(?<= )/);
      let written = 0;
      for (const piece of pieces) {
        if (signal?.aborted)
          throw new LLMError("cancelled", "the answer was cancelled", { provider: "fake" });
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        else await Promise.resolve();
        if (written >= maxOutputTokens) {
          yield {
            type: "done",
            finishReason: "length",
            usage: { promptTokens: undefined, outputTokens: written },
          };
          return;
        }
        written += 1;
        yield { type: "text", text: piece };
      }
      yield {
        type: "done",
        finishReason: "stop",
        usage: { promptTokens: Math.ceil(prompt.length / 4), outputTokens: written },
      };
    },
  };
}
