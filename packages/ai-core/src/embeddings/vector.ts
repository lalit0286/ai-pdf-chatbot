/**
 * Vector maths, written out by hand so every step is visible.
 *
 * A vector here is a plain array of numbers: one embedding. Every function
 * refuses input that would give a meaningless answer instead of returning NaN
 * or 0 quietly: vectors of different lengths (they come from different
 * models or settings), empty or all-zero vectors (no direction, so no angle),
 * and NaN or Infinity anywhere.
 */
export type Vector = readonly number[];

export type VectorErrorKind = "dimension_mismatch" | "empty" | "zero_vector" | "not_finite";

export class VectorError extends Error {
  constructor(
    readonly kind: VectorErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "VectorError";
  }
}

function checkVector(vector: Vector, name: string): void {
  if (vector.length === 0) throw new VectorError("empty", `${name} has no dimensions`);
  for (let i = 0; i < vector.length; i++) {
    if (!Number.isFinite(vector[i])) {
      throw new VectorError("not_finite", `${name}[${i}] is not a finite number`);
    }
  }
}

function checkPair(a: Vector, b: Vector): void {
  checkVector(a, "a");
  checkVector(b, "b");
  if (a.length !== b.length) {
    throw new VectorError(
      "dimension_mismatch",
      `vectors have different dimensions (${a.length} and ${b.length}); they cannot be compared`,
    );
  }
}

/**
 * a·b = a[0]*b[0] + a[1]*b[1] + ...
 *
 * [1, 2, 3]·[4, 5, 6] = 4 + 10 + 18 = 32. Large when the vectors point the
 * same way, 0 when they are at right angles, negative when they point apart.
 * It also grows with their lengths, which is why cosine divides them out.
 */
export function dotProduct(a: Vector, b: Vector): number {
  checkPair(a, b);
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] as number) * (b[i] as number);
  if (!Number.isFinite(sum)) throw new VectorError("not_finite", "the dot product overflowed");
  return sum;
}

/**
 * Length (L2 norm): √(a[0]² + a[1]² + ...). ‖[3, 4]‖ = √(9 + 16) = 5.
 *
 * Computed as max·√Σ(x/max)², which is the same number but cannot overflow
 * for very large components or underflow to 0 for very small ones.
 */
export function norm(vector: Vector): number {
  checkVector(vector, "vector");
  let max = 0;
  for (const x of vector) max = Math.max(max, Math.abs(x));
  if (max === 0) return 0;
  let sum = 0;
  for (const x of vector) sum += (x / max) ** 2;
  return max * Math.sqrt(sum);
}

/**
 * The same direction with length 1: [3, 4] → [0.6, 0.8]. After this, the dot
 * product of two vectors equals their cosine similarity.
 */
export function normalize(vector: Vector): number[] {
  const length = norm(vector);
  if (length === 0) {
    throw new VectorError("zero_vector", "a zero vector has no direction and cannot be normalized");
  }
  return vector.map((x) => x / length);
}

/**
 * cos θ = a·b / (‖a‖‖b‖): the angle between the vectors, ignoring their
 * lengths. 1 means the same direction, 0 unrelated (at right angles), -1
 * opposite. Embedding models rarely produce negative scores for real text.
 */
export function cosineSimilarity(a: Vector, b: Vector): number {
  checkPair(a, b);
  const unitA = normalize(a);
  const unitB = normalize(b);
  let sum = 0;
  for (let i = 0; i < unitA.length; i++) sum += (unitA[i] as number) * (unitB[i] as number);
  // Rounding can give 1.0000000000000002 for identical vectors.
  return Math.min(1, Math.max(-1, sum));
}

/**
 * Straight-line distance: √Σ(a[i] - b[i])². 0 means identical; larger is
 * farther. For unit vectors it ranks results exactly like cosine:
 * distance² = 2 - 2·cos.
 */
export function euclideanDistance(a: Vector, b: Vector): number {
  checkPair(a, b);
  const difference = a.map((x, i) => x - (b[i] as number));
  return norm(difference);
}
