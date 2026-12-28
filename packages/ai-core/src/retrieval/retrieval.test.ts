import { describe, expect, it } from "vitest";
import type { EmbeddingProvider } from "../embeddings/provider";
import type { VectorMatch, VectorQuery, VectorStore } from "../vector-store/vector-store";
import { fitToBudget } from "./context";
import { mergePassages, type Passage, type RetrievedChunk } from "./passages";
import { retrieve, type ChunkText } from "./retrieve";

/** A page's cleaned text, cut into overlapping chunks exactly as the chunker records them. */
const PAGE = "Alpha beta gamma. Delta epsilon zeta. Eta theta iota. Kappa lambda mu.";

function chunk(
  index: number,
  start: number,
  end: number,
  overrides: Partial<RetrievedChunk> = {},
): RetrievedChunk {
  return {
    chunkId: `c${index}`,
    documentId: "doc-1",
    filename: "a.pdf",
    pageNumber: 1,
    chunkIndex: index,
    startOffset: start,
    endOffset: end,
    content: PAGE.slice(start, end),
    score: 0.5,
    ...overrides,
  };
}

describe("mergePassages", () => {
  it("joins overlapping chunks of one page into the page's exact text", () => {
    const passages = mergePassages([
      chunk(1, 12, 37, { score: 0.7 }),
      chunk(0, 0, 18, { score: 0.6 }),
      chunk(2, 30, 53, { score: 0.4 }),
    ]);
    expect(passages).toHaveLength(1);
    expect(passages[0]).toMatchObject({
      text: PAGE.slice(0, 53),
      chunkIds: ["c0", "c1", "c2"],
      firstChunkIndex: 0,
      lastChunkIndex: 2,
      startOffset: 0,
      endOffset: 53,
      score: 0.7,
    });
  });

  it("joins chunks that touch, and keeps a contained chunk from adding text", () => {
    const [passage] = mergePassages([chunk(0, 0, 18), chunk(1, 18, 37), chunk(2, 20, 30)]);
    expect(passage?.text).toBe(PAGE.slice(0, 37));
    expect(passage?.chunkIds).toEqual(["c0", "c1", "c2"]);
  });

  it("keeps chunks with a gap between them apart, rather than guess the gap", () => {
    const passages = mergePassages([chunk(0, 0, 17, { score: 0.6 }), chunk(2, 38, 53)]);
    expect(passages.map((p) => p.text)).toEqual([PAGE.slice(0, 17), PAGE.slice(38, 53)]);
  });

  it("never joins across pages or documents", () => {
    const passages = mergePassages([
      chunk(0, 0, 18),
      chunk(1, 12, 37, { pageNumber: 2 }),
      chunk(2, 12, 37, { documentId: "doc-2" }),
    ]);
    expect(passages).toHaveLength(3);
  });

  it("orders passages best first, ties in document order", () => {
    const passages = mergePassages([
      chunk(5, 0, 10, { pageNumber: 3, score: 0.5 }),
      chunk(9, 0, 10, { pageNumber: 1, score: 0.5 }),
      chunk(7, 0, 10, { pageNumber: 2, score: 0.9 }),
    ]);
    expect(passages.map((p) => p.pageNumber)).toEqual([2, 1, 3]);
  });
});

describe("fitToBudget", () => {
  const passage = (text: string, score: number): Passage => ({
    documentId: "d",
    filename: "a.pdf",
    pageNumber: 1,
    chunkIds: [text],
    firstChunkIndex: 0,
    lastChunkIndex: 0,
    startOffset: 0,
    endOffset: text.length,
    text,
    score,
  });
  const words = (text: string) => text.split(" ").length;

  it("keeps whole passages, best first, skipping one that does not fit", () => {
    const fitted = fitToBudget(
      [passage("a b c d", 0.9), passage("e f g h i j", 0.8), passage("k l", 0.7)],
      { maxTokens: 7, countTokens: words },
    );
    expect(fitted.passages.map((p) => p.text)).toEqual(["a b c d", "k l"]);
    expect(fitted).toMatchObject({ tokens: 6, dropped: 1 });
    expect(fitted.passages[0]?.tokens).toBe(4);
  });

  it("returns nothing rather than cut a passage bigger than the whole budget", () => {
    const fitted = fitToBudget([passage("a b c d e", 0.9)], { maxTokens: 3, countTokens: words });
    expect(fitted).toMatchObject({ passages: [], tokens: 0, dropped: 1 });
  });

  it("refuses a budget that is not a positive whole number", () => {
    expect(() => fitToBudget([], { maxTokens: 0 })).toThrow(RangeError);
  });
});

// --- retrieve ----------------------------------------------------------------

function setUp(matches: VectorMatch[], rows: ChunkText[]) {
  const calls = {
    questions: [] as string[],
    queries: [] as VectorQuery[],
    lookups: [] as string[][],
  };
  const provider = {
    spaceId: "space-1",
    info: {} as EmbeddingProvider["info"],
    embedDocuments: () => Promise.reject(new Error("not used")),
    embedQuery: (text: string) => {
      calls.questions.push(text);
      return Promise.resolve({
        vector: [1, 0],
        usage: { inputTokens: 3 },
        stats: { requests: 1, retries: 0, estimatedTokens: 4 },
      });
    },
  } satisfies EmbeddingProvider;
  const store = {
    search: (query: VectorQuery) => {
      calls.queries.push(query);
      return Promise.resolve(matches);
    },
  } as unknown as VectorStore;
  const chunks = {
    findChunks: (_userId: string, ids: readonly string[]) => {
      calls.lookups.push([...ids]);
      return Promise.resolve(rows.filter((row) => ids.includes(row.chunkId)));
    },
  };
  let clock = 0;
  const now = () => (clock += 10);
  return { deps: { provider, store, chunks, now }, calls };
}

const text = (c: RetrievedChunk): ChunkText => {
  const { score: _score, ...rest } = c;
  return rest;
};
const settings = { topK: 5, minScore: 0.33, maxContextTokens: 1000 };

describe("retrieve", () => {
  it("embeds the question, searches the user's documents in the provider's space, and merges", async () => {
    const c0 = chunk(0, 0, 18);
    const c1 = chunk(1, 12, 37);
    const { deps, calls } = setUp(
      [
        { chunkId: "c1", documentId: "doc-1", score: 0.8 },
        { chunkId: "c0", documentId: "doc-1", score: 0.6 },
      ],
      [text(c0), text(c1)],
    );
    const result = await retrieve(deps, {
      ...settings,
      userId: "u1",
      question: "  what is delta?  ",
      documentIds: ["doc-1"],
    });
    expect(calls.questions).toEqual(["what is delta?"]);
    expect(calls.queries[0]).toEqual({
      userId: "u1",
      embeddingSpace: "space-1",
      vector: [1, 0],
      documentIds: ["doc-1"],
      topK: 5,
    });
    expect(result.passages).toHaveLength(1);
    expect(result.passages[0]).toMatchObject({ text: PAGE.slice(0, 37), score: 0.8 });
    expect(result).toMatchObject({
      candidates: 2,
      belowMinScore: 0,
      bestScore: 0.8,
      missingChunks: 0,
    });
    expect(result.timings).toEqual({ embeddingMs: 10, searchMs: 10, loadMs: 10 });
  });

  it("drops matches below the minimum score but still reports the best score", async () => {
    const { deps, calls } = setUp(
      [
        { chunkId: "c0", documentId: "doc-1", score: 0.31 },
        { chunkId: "c1", documentId: "doc-1", score: 0.2 },
      ],
      [text(chunk(0, 0, 18)), text(chunk(1, 12, 37))],
    );
    const result = await retrieve(deps, {
      ...settings,
      userId: "u1",
      question: "q",
      documentIds: ["doc-1"],
    });
    expect(result).toMatchObject({
      passages: [],
      candidates: 2,
      belowMinScore: 2,
      bestScore: 0.31,
    });
    expect(calls.lookups).toEqual([]);
  });

  it("keeps every match when there is no minimum score", async () => {
    const { deps } = setUp(
      [{ chunkId: "c0", documentId: "doc-1", score: -0.2 }],
      [text(chunk(0, 0, 18))],
    );
    const result = await retrieve(deps, {
      ...settings,
      minScore: undefined,
      userId: "u1",
      question: "q",
      documentIds: ["doc-1"],
    });
    expect(result.passages).toHaveLength(1);
  });

  it("leaves out matches whose chunk is gone or belongs to another document", async () => {
    const { deps } = setUp(
      [
        { chunkId: "c0", documentId: "doc-1", score: 0.9 },
        { chunkId: "gone", documentId: "doc-1", score: 0.8 },
        { chunkId: "c2", documentId: "doc-9", score: 0.7 },
      ],
      [text(chunk(0, 0, 18)), text(chunk(2, 30, 53))],
    );
    const result = await retrieve(deps, {
      ...settings,
      userId: "u1",
      question: "q",
      documentIds: ["doc-1"],
    });
    expect(result.passages.map((p) => p.chunkIds)).toEqual([["c0"]]);
    expect(result.missingChunks).toBe(2);
  });

  it("calls nothing when there are no documents to search", async () => {
    const { deps, calls } = setUp([], []);
    const result = await retrieve(deps, {
      ...settings,
      userId: "u1",
      question: "q",
      documentIds: [],
    });
    expect(result).toMatchObject({ passages: [], embedding: null, bestScore: null });
    expect(calls.questions).toEqual([]);
  });

  it("refuses an empty question", async () => {
    const { deps } = setUp([], []);
    await expect(
      retrieve(deps, { ...settings, userId: "u1", question: "   ", documentIds: ["doc-1"] }),
    ).rejects.toThrow(RangeError);
  });
});
