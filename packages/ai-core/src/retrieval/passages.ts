/**
 * Turns matched chunks into passages: neighbouring chunks of the same page
 * are joined back into one stretch of text, so the overlap between them is
 * not shown (or later sent to a model) twice.
 */

/** A matched chunk with its text and position, as retrieval loads it. */
export interface RetrievedChunk {
  chunkId: string;
  documentId: string;
  filename: string;
  /** 1-based. Chunks never span pages. */
  pageNumber: number;
  /** 0-based position in the document. */
  chunkIndex: number;
  /** UTF-16 offsets into the page's cleaned text: pageText.slice(start, end) === content. */
  startOffset: number;
  endOffset: number;
  content: string;
  /** Cosine similarity to the question, -1 to 1. */
  score: number;
}

/** One continuous stretch of a page, made of one or more matched chunks. */
export interface Passage {
  documentId: string;
  filename: string;
  pageNumber: number;
  /** The chunks it was made from, in page order. */
  chunkIds: string[];
  firstChunkIndex: number;
  lastChunkIndex: number;
  startOffset: number;
  endOffset: number;
  text: string;
  /** The best score of its chunks. */
  score: number;
}

/** Highest score first; ties in document order, so the result is stable. */
export function comparePassages(a: Passage, b: Passage): number {
  return (
    b.score - a.score ||
    a.documentId.localeCompare(b.documentId) ||
    a.pageNumber - b.pageNumber ||
    a.startOffset - b.startOffset
  );
}

const pageKey = (chunk: RetrievedChunk) => `${chunk.documentId}\u0000${chunk.pageNumber}`;

/**
 * Joins chunks of the same document and page whose text overlaps or touches
 * (next.startOffset <= current.endOffset). The join is exact: the next
 * chunk contributes only what comes after the current end, which is the
 * page's own text because content === pageText.slice(start, end). Chunks
 * with a gap between them stay separate passages: the gap's text is not
 * stored, and guessing it could invent content.
 */
export function mergePassages(chunks: readonly RetrievedChunk[]): Passage[] {
  const byPage = new Map<string, RetrievedChunk[]>();
  for (const chunk of chunks) {
    const key = pageKey(chunk);
    const list = byPage.get(key);
    if (list) list.push(chunk);
    else byPage.set(key, [chunk]);
  }

  const passages: Passage[] = [];
  for (const pageChunks of byPage.values()) {
    const ordered = [...pageChunks].sort(
      (a, b) => a.startOffset - b.startOffset || a.chunkIndex - b.chunkIndex,
    );
    let current: Passage | undefined;
    for (const chunk of ordered) {
      if (current && chunk.startOffset <= current.endOffset) {
        if (chunk.endOffset > current.endOffset) {
          current.text += chunk.content.slice(current.endOffset - chunk.startOffset);
          current.endOffset = chunk.endOffset;
        }
        current.chunkIds.push(chunk.chunkId);
        current.firstChunkIndex = Math.min(current.firstChunkIndex, chunk.chunkIndex);
        current.lastChunkIndex = Math.max(current.lastChunkIndex, chunk.chunkIndex);
        current.score = Math.max(current.score, chunk.score);
        continue;
      }
      current = {
        documentId: chunk.documentId,
        filename: chunk.filename,
        pageNumber: chunk.pageNumber,
        chunkIds: [chunk.chunkId],
        firstChunkIndex: chunk.chunkIndex,
        lastChunkIndex: chunk.chunkIndex,
        startOffset: chunk.startOffset,
        endOffset: chunk.endOffset,
        text: chunk.content,
        score: chunk.score,
      };
      passages.push(current);
    }
  }
  return passages.sort(comparePassages);
}
