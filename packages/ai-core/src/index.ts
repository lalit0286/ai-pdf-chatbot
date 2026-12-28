/**
 * @pdf-chat/ai-core: the RAG pipeline, with no I/O of its own.
 *
 * Rule: nothing here may import Express, Prisma, the file system or a vendor
 * SDK. Anything that touches the outside world is an interface that apps/api
 * implements.
 *
 *   text/        Phases 5-6   cleaning, length measures, token estimate
 *   chunking/    Phase 5      text -> chunks
 *   embeddings/  Phase 6      EmbeddingProvider interface, vector maths, embedding
 *                             spaces, batching and response validation
 *   vector-store/ Phase 7     VectorStore interface, shared validation and scoring
 *   interfaces/  Phases 8-9   LLMProvider
 *   retrieval/   Phase 8      question -> relevant chunks -> passages within a budget
 *   prompts/     Phases 8-9   prompt templates
 */
export { cleanText } from "./text/clean";
export {
  characters,
  estimatedTokens,
  type LengthFunction,
  type LengthMeasure,
} from "./text/length";
export { estimateTokens, tokenEstimate } from "./text/tokens";
export { inspectTextLayer, MIN_TEXT_PER_PAGE, type TextLayerReport } from "./text/text-layer";
export { chunkPages, type Chunk, type PageText } from "./chunking/chunk";
export {
  CHUNKER_VERSION,
  chunkingRecord,
  DEFAULT_CHUNKING,
  InvalidChunkingSettingsError,
  MAX_CHUNK_SIZE,
  MIN_CHUNK_SIZE,
  validateChunkingSettings,
  type ChunkingOptions,
  type ChunkingRecord,
  type ChunkingSettings,
} from "./chunking/settings";
export {
  cosineSimilarity,
  dotProduct,
  euclideanDistance,
  norm,
  normalize,
  VectorError,
  type Vector,
  type VectorErrorKind,
} from "./embeddings/vector";
export {
  EmbeddingError,
  isTemporaryEmbeddingError,
  type EmbeddingErrorDetails,
  type EmbeddingErrorKind,
} from "./embeddings/errors";
export type {
  CancellationSignal,
  DocumentEmbeddings,
  EmbedOptions,
  EmbeddingCallStats,
  EmbeddingModelInfo,
  EmbeddingProvider,
  EmbeddingUsage,
  QueryEmbedding,
} from "./embeddings/provider";
export {
  EMBEDDING_SPACE_VERSION,
  embeddingSpaceId,
  type EmbeddingSpaceParts,
} from "./embeddings/space";
export { planBatches, type BatchLimits } from "./embeddings/batching";
export { validateEmbeddings } from "./embeddings/validate";
export {
  DEFAULT_TOP_K,
  isTemporaryVectorStoreError,
  MAX_TOP_K,
  VectorStoreError,
  type DeleteOptions,
  type StoredVectorKey,
  type StoreOptions,
  type VectorMatch,
  type VectorQuery,
  type VectorRecord,
  type VectorStore,
  type VectorStoreErrorKind,
} from "./vector-store/vector-store";
export {
  checkedUnitVector,
  checkQuery,
  checkRecords,
  compareMatches,
  settle,
  throwIfCancelled,
  TopK,
  unitCosine,
  type CheckedQuery,
  type CheckedRecord,
} from "./vector-store/validate";
export {
  comparePassages,
  mergePassages,
  type Passage,
  type RetrievedChunk,
} from "./retrieval/passages";
export {
  fitToBudget,
  type ContextBudget,
  type ContextPassage,
  type FittedContext,
} from "./retrieval/context";
export {
  retrieve,
  type ChunkSource,
  type ChunkText,
  type RetrievalDependencies,
  type RetrievalRequest,
  type RetrievalResult,
  type RetrievalSettings,
} from "./retrieval/retrieve";
