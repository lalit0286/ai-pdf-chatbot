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
 *   retrieval/   Phase 8      question -> relevant chunks -> passages within a budget
 *   llm/         Phase 9      LLMProvider interface (streamed generation) and its errors
 *   prompts/     Phase 9      the answer prompt and its token budget
 *   answers/     Phase 9      passages -> streamed answer with citations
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
export {
  LLMError,
  type ChatMessage,
  type FinishReason,
  type GenerateOptions,
  type GenerationEvent,
  type GenerationUsage,
  type LLMErrorKind,
  type LLMModelInfo,
  type LLMProvider,
} from "./llm/provider";
export {
  ANSWER_PROMPT_VERSION,
  ANSWER_SYSTEM_PROMPT,
  buildAnswerMessages,
  NOT_FOUND_ANSWER,
  PASSAGE_OVERHEAD_TOKENS,
  passageTokenBudget,
  type PromptBudgetInput,
  type PromptPassage,
} from "./prompts/answer-prompt";
export {
  generateAnswer,
  isNotFoundAnswer,
  type AnswerDone,
  type AnswerEvent,
  type AnswerOutcome,
  type AnswerRequest,
} from "./answers/answer";
