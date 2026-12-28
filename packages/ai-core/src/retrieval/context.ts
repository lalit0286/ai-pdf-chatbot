import { estimateTokens } from "../text/tokens";
import type { Passage } from "./passages";

export interface ContextBudget {
  /** Most tokens of passage text to keep, across all passages. */
  maxTokens: number;
  /** How to count; defaults to the package's local estimate. */
  countTokens?: (text: string) => number;
}

export interface ContextPassage extends Passage {
  /** Its size by the budget's count. */
  tokens: number;
}

export interface FittedContext {
  /** Best first, each whole: a passage is never cut. */
  passages: ContextPassage[];
  /** Sum of their tokens: at most the budget. */
  tokens: number;
  /** Passages that matched but did not fit. */
  dropped: number;
}

/**
 * Keeps the best passages that fit the budget, whole. Takes them in the
 * given order (best first); one that does not fit is skipped and a smaller,
 * lower-scoring one may still be taken. Passages are never cut: half a
 * sentence can change its meaning, and the text shown must be the document's.
 */
export function fitToBudget(passages: readonly Passage[], budget: ContextBudget): FittedContext {
  if (!Number.isInteger(budget.maxTokens) || budget.maxTokens < 1) {
    throw new RangeError("maxTokens must be a positive whole number");
  }
  const count = budget.countTokens ?? estimateTokens;
  const kept: ContextPassage[] = [];
  let tokens = 0;
  let dropped = 0;
  for (const passage of passages) {
    const size = count(passage.text);
    if (tokens + size > budget.maxTokens) {
      dropped += 1;
      continue;
    }
    kept.push({ ...passage, tokens: size });
    tokens += size;
  }
  return { passages: kept, tokens, dropped };
}
