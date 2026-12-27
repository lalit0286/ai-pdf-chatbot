export interface BatchLimits {
  /** Most items in one batch. */
  maxItems: number;
  /** Most tokens summed over one batch's items. */
  maxTokens: number;
}

/**
 * Groups items, in order, into as few batches as both limits allow.
 *
 * Takes each item's token count and returns batches of indexes. Batches are
 * consecutive runs, so putting the results back in order is concatenation.
 * Greedy is optimal here: with the order fixed, closing a batch only when the
 * next item does not fit gives the fewest batches.
 *
 * Every single item must already fit (checked before, with a clear error);
 * this throws if one does not, rather than make a batch the provider refuses.
 */
export function planBatches(tokenCounts: readonly number[], limits: BatchLimits): number[][] {
  const { maxItems, maxTokens } = limits;
  if (!Number.isInteger(maxItems) || maxItems < 1) throw new Error("maxItems must be at least 1");
  if (!(maxTokens > 0)) throw new Error("maxTokens must be positive");

  const batches: number[][] = [];
  let current: number[] = [];
  let currentTokens = 0;
  tokenCounts.forEach((tokens, index) => {
    if (!(tokens >= 0) || !Number.isFinite(tokens)) {
      throw new Error(`token count at ${index} must be a finite number, 0 or more`);
    }
    if (tokens > maxTokens) {
      throw new Error(`item ${index} alone exceeds the batch token limit`);
    }
    if (current.length === maxItems || currentTokens + tokens > maxTokens) {
      batches.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(index);
    currentTokens += tokens;
  });
  if (current.length > 0) batches.push(current);
  return batches;
}
