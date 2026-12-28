import type {
  CancellationSignal,
  EmbeddingProvider,
  EmbeddingUsage,
  EmbeddingCallStats,
} from "../embeddings/provider";
import type { VectorStore } from "../vector-store/vector-store";
import { fitToBudget, type ContextPassage } from "./context";
import { mergePassages, type RetrievedChunk } from "./passages";

/** A chunk's text and position, without a score: what the database holds. */
export type ChunkText = Omit<RetrievedChunk, "score">;

/**
 * Where chunk text comes from (PostgreSQL in apps/api). The vector store
 * holds no text, so every match is turned into text through this, scoped to
 * the user again: a wrong match from the store can never show another
 * user's text.
 */
export interface ChunkSource {
  /** The chunks with these IDs that belong to the user. Others are left out. */
  findChunks(userId: string, chunkIds: readonly string[]): Promise<ChunkText[]>;
}

export interface RetrievalDependencies {
  provider: EmbeddingProvider;
  store: VectorStore;
  chunks: ChunkSource;
  /** Milliseconds, for timings. Defaults to Date.now. */
  now?: () => number;
}

export interface RetrievalSettings {
  /** Chunks to fetch from the store, best first. */
  topK: number;
  /**
   * Chunks scoring below this are dropped. Model-specific: a value measured
   * for one model means nothing for another. Undefined: keep all topK.
   */
  minScore: number | undefined;
  /** Most tokens of passage text to return. */
  maxContextTokens: number;
}

export interface RetrievalRequest extends RetrievalSettings {
  userId: string;
  question: string;
  /**
   * The documents to search: the caller has checked they are the user's,
   * READY, and embedded in the provider's space. Empty: nothing is searched
   * and the provider is not called.
   */
  documentIds: readonly string[];
  signal?: CancellationSignal;
}

export interface RetrievalResult {
  /** Best first, whole, within the token budget. */
  passages: ContextPassage[];
  contextTokens: number;
  /** Chunks the store returned (at most topK), before the minimum score. */
  candidates: number;
  /** Of those, how many scored below minScore. */
  belowMinScore: number;
  /** Matches whose chunk is no longer in the database (deleted meanwhile). */
  missingChunks: number;
  /** Passages that matched but did not fit the budget. */
  droppedForBudget: number;
  /** The best candidate's score, even below the minimum. Null when there was none. */
  bestScore: number | null;
  /** The question's embedding call; null when nothing was searched. */
  embedding: { usage: EmbeddingUsage | undefined; stats: EmbeddingCallStats } | null;
  timings: { embeddingMs: number; searchMs: number; loadMs: number };
}

/**
 * Question -> relevant passages, for one user.
 *
 *   1. embed the question (with the model's query instruction, if any);
 *   2. search the user's vectors in the provider's embedding space;
 *   3. drop matches below minScore;
 *   4. load their text from the chunk source, scoped to the user;
 *   5. join neighbouring chunks into passages;
 *   6. keep the best passages that fit the token budget.
 *
 * Throws EmbeddingError or VectorStoreError as the provider or store do.
 */
export async function retrieve(
  { provider, store, chunks, now = Date.now }: RetrievalDependencies,
  request: RetrievalRequest,
): Promise<RetrievalResult> {
  const { userId, documentIds, topK, minScore, maxContextTokens, signal } = request;
  const question = request.question.trim();
  if (!question) throw new RangeError("question must not be empty");

  const empty: RetrievalResult = {
    passages: [],
    contextTokens: 0,
    candidates: 0,
    belowMinScore: 0,
    missingChunks: 0,
    droppedForBudget: 0,
    bestScore: null,
    embedding: null,
    timings: { embeddingMs: 0, searchMs: 0, loadMs: 0 },
  };
  if (documentIds.length === 0) return empty;

  const embedStart = now();
  const query = await provider.embedQuery(question, signal ? { signal } : {});
  const searchStart = now();
  const matches = await store.search(
    { userId, embeddingSpace: provider.spaceId, vector: query.vector, documentIds, topK },
    signal ? { signal } : {},
  );
  const loadStart = now();
  const relevant =
    minScore === undefined ? matches : matches.filter((match) => match.score >= minScore);
  const texts = new Map(
    (relevant.length > 0
      ? await chunks.findChunks(
          userId,
          relevant.map((match) => match.chunkId),
        )
      : []
    ).map((chunk) => [chunk.chunkId, chunk]),
  );
  const found: RetrievedChunk[] = [];
  for (const match of relevant) {
    const chunk = texts.get(match.chunkId);
    // The store's documentId must agree with the database's.
    if (chunk && chunk.documentId === match.documentId)
      found.push({ ...chunk, score: match.score });
  }
  const context = fitToBudget(mergePassages(found), { maxTokens: maxContextTokens });
  const end = now();

  return {
    passages: context.passages,
    contextTokens: context.tokens,
    candidates: matches.length,
    belowMinScore: matches.length - relevant.length,
    missingChunks: relevant.length - found.length,
    droppedForBudget: context.dropped,
    bestScore: matches[0]?.score ?? null,
    embedding: { usage: query.usage, stats: query.stats },
    timings: {
      embeddingMs: searchStart - embedStart,
      searchMs: loadStart - searchStart,
      loadMs: end - loadStart,
    },
  };
}
