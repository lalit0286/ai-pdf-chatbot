/**
 * @pdf-chat/ai-core: the RAG pipeline, with no I/O of its own.
 *
 * Rule: nothing here may import Express, Prisma, the file system or a vendor
 * SDK. Anything that touches the outside world is an interface that apps/api
 * implements.
 *
 *   text/        Phase 5      cleaning, length measures
 *   chunking/    Phase 5      text -> chunks
 *   interfaces/  Phases 6-9   EmbeddingProvider, VectorStore, LLMProvider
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
