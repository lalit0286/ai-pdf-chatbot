import {
  EmbeddingError,
  retrieve,
  VectorStoreError,
  type CancellationSignal,
  type EmbeddingProvider,
  type VectorStore,
} from "@pdf-chat/ai-core";
import {
  findChunksForUser,
  listDocumentsForSearch,
  type DatabaseClient,
  type DocumentForSearch,
} from "@pdf-chat/database";
import type { NotSearchedDocument, SearchRequest, SearchResponse } from "@pdf-chat/shared";
import type { Logger } from "pino";
import { AppError } from "../../utils/app-error";
import type { ResolvedRetrievalSettings } from "./search-config";

export interface SearchServiceDependencies {
  db: DatabaseClient;
  /** Undefined when embedding is off (EMBEDDING_PROVIDER=none): searches answer 503. */
  provider: EmbeddingProvider | undefined;
  store: VectorStore | undefined;
  settings: ResolvedRetrievalSettings;
  logger: Logger;
  /** Milliseconds, for timings. Defaults to performance.now. */
  now?: () => number;
}

export interface SearchOptions {
  signal?: CancellationSignal;
  /**
   * At most this many tokens of passage text, below the configured
   * RETRIEVAL_MAX_CONTEXT_TOKENS: what still fits a model's prompt.
   */
  maxContextTokens?: number;
}

export interface SearchService {
  /**
   * Finds the passages of the user's documents closest to the question.
   * Throws AppError for what the user should see; rethrows a cancellation
   * when `signal` aborted (the client went away).
   */
  search(userId: string, request: SearchRequest, options?: SearchOptions): Promise<SearchResponse>;
}

export const SEARCH_MESSAGES = {
  off: "Search is off: no embedding model is configured on the server (EMBEDDING_PROVIDER=none).",
  ollamaDown:
    "Ollama isn't running on this computer, so your question can't be searched. Start the Ollama app (or run `ollama serve`), then try again.",
  providerDown: "The embedding service couldn't be reached. Try again in a moment.",
  providerBusy: "The embedding service is busy. Try again in a moment.",
  tooLong: "That question is too long for the embedding model. Shorten it and try again.",
  misconfigured:
    "Search isn't available because of an embedding configuration problem. The server log has the details.",
  storeBusy: "The search index is busy. Try again in a moment.",
  unknownDocuments: "One or more of these documents don't exist.",
} as const;

export const modelMissingMessage = (model: string) =>
  `The embedding model isn't downloaded. Run "ollama pull ${model}" on this computer, then try again.`;

/** Why a document is not searched, or null when it is. */
function notSearchedReason(
  document: DocumentForSearch,
  spaceId: string,
): NotSearchedDocument["reason"] | null {
  if (document.status === "FAILED") return "failed";
  if (document.status !== "READY") return "processing";
  return document.embeddingSpace === spaceId ? null : "needs_reindex";
}

/** The AppError a user should see for a failed embedding call. */
function embeddingFailure(error: EmbeddingError, provider: EmbeddingProvider): AppError {
  const local = provider.info.provider === "ollama";
  switch (error.kind) {
    case "network":
    case "timeout":
      return new AppError(
        "SERVICE_UNAVAILABLE",
        local ? SEARCH_MESSAGES.ollamaDown : SEARCH_MESSAGES.providerDown,
      );
    case "rate_limited":
    case "server_error":
      return new AppError("SERVICE_UNAVAILABLE", SEARCH_MESSAGES.providerBusy);
    case "model_not_found":
      return new AppError("SERVICE_UNAVAILABLE", modelMissingMessage(provider.info.model));
    case "input_too_long":
      return new AppError("BAD_REQUEST", SEARCH_MESSAGES.tooLong);
    default:
      return new AppError("SERVICE_UNAVAILABLE", SEARCH_MESSAGES.misconfigured);
  }
}

export function createSearchService({
  db,
  provider,
  store,
  settings,
  logger,
  now = () => performance.now(),
}: SearchServiceDependencies): SearchService {
  return {
    async search(userId, request, { signal, maxContextTokens } = {}) {
      if (!provider || !store) throw new AppError("SERVICE_UNAVAILABLE", SEARCH_MESSAGES.off);
      const start = now();

      const documents = await listDocumentsForSearch(db, userId, request.documentIds);
      if (request.documentIds) {
        const found = new Set(documents.map((document) => document.id));
        // Missing and other users' documents look the same: nothing to probe.
        if (request.documentIds.some((id) => !found.has(id))) {
          throw new AppError("NOT_FOUND", SEARCH_MESSAGES.unknownDocuments);
        }
      }
      const searchable: string[] = [];
      const notSearched: NotSearchedDocument[] = [];
      for (const document of documents) {
        const reason = notSearchedReason(document, provider.spaceId);
        if (reason) notSearched.push({ id: document.id, filename: document.filename, reason });
        else searchable.push(document.id);
      }

      const minScore = settings.minScore ?? null;
      if (searchable.length === 0) {
        return {
          status: "no_documents",
          passages: [],
          searchedDocuments: 0,
          notSearched,
          minScore,
          bestScore: null,
          timings: { embeddingMs: 0, searchMs: 0, totalMs: Math.round(now() - start) },
        };
      }

      let result;
      try {
        result = await retrieve(
          {
            provider,
            store,
            chunks: { findChunks: (owner, ids) => findChunksForUser(db, owner, ids) },
            now,
          },
          {
            userId,
            question: request.question,
            documentIds: searchable,
            topK: request.topK ?? settings.topK,
            minScore: settings.minScore,
            maxContextTokens: Math.max(
              1,
              Math.min(settings.maxContextTokens, maxContextTokens ?? Infinity),
            ),
            ...(signal && { signal }),
          },
        );
      } catch (error) {
        if (signal?.aborted) throw error;
        if (error instanceof EmbeddingError) {
          const failure = embeddingFailure(error, provider);
          const level = failure.message === SEARCH_MESSAGES.misconfigured ? "error" : "warn";
          // The question is never logged.
          logger[level]({ err: error, kind: error.kind }, "search: embedding the question failed");
          throw failure;
        }
        if (error instanceof VectorStoreError && error.temporary) {
          logger.warn({ err: error }, "search: vector store unavailable");
          throw new AppError("SERVICE_UNAVAILABLE", SEARCH_MESSAGES.storeBusy);
        }
        throw error;
      }

      const totalMs = Math.round(now() - start);
      logger.info(
        {
          searched: searchable.length,
          notSearched: notSearched.length,
          candidates: result.candidates,
          belowMinScore: result.belowMinScore,
          passages: result.passages.length,
          droppedForBudget: result.droppedForBudget,
          missingChunks: result.missingChunks,
          bestScore: result.bestScore,
          minScore,
          contextTokens: result.contextTokens,
          embeddingMs: Math.round(result.timings.embeddingMs),
          searchMs: Math.round(result.timings.searchMs),
          totalMs,
        },
        "search",
      );
      return {
        status: result.passages.length > 0 ? "ok" : "no_relevant_matches",
        passages: result.passages.map((passage) => ({
          documentId: passage.documentId,
          filename: passage.filename,
          pageNumber: passage.pageNumber,
          chunkIds: passage.chunkIds,
          firstChunkIndex: passage.firstChunkIndex,
          lastChunkIndex: passage.lastChunkIndex,
          text: passage.text,
          // Rounding can put a cosine a hair outside [-1, 1].
          score: Math.min(1, Math.max(-1, passage.score)),
        })),
        searchedDocuments: searchable.length,
        notSearched,
        minScore,
        bestScore: result.bestScore,
        timings: {
          embeddingMs: Math.round(result.timings.embeddingMs),
          searchMs: Math.round(result.timings.searchMs),
          totalMs,
        },
      };
    },
  };
}
