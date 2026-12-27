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
 *   interfaces/  Phases 7-9   VectorStore, LLMProvider
 *   retrieval/   Phase 8      question -> relevant chunks -> context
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
