/**
 * @pdf-chat/ai-core: the RAG pipeline, with no I/O of its own.
 *
 * Rule: nothing here may import Express, Prisma or a vendor SDK. Anything that
 * touches the outside world is an interface that apps/api implements.
 *
 * Intentionally empty in Phase 1. Planned contents:
 *   chunking/    Phase 5      text -> chunks
 *   interfaces/  Phases 6-9   EmbeddingProvider, VectorStore, LLMProvider
 *   retrieval/   Phase 8      question -> relevant chunks -> context
 *   prompts/     Phases 8-9   prompt templates
 */
export {};
