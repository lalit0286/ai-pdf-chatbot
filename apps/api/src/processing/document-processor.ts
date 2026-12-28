import { Buffer } from "node:buffer";
import {
  chunkingRecord,
  chunkPages,
  cleanText,
  inspectTextLayer,
  type ChunkingOptions,
} from "@pdf-chat/ai-core";
import {
  claimDocumentForProcessing,
  markDocumentFailed,
  saveExtraction,
  type DatabaseClient,
} from "@pdf-chat/database";
import type { Logger } from "pino";
import {
  ExtractionAbortedError,
  PdfExtractionError,
  type ExtractionLimits,
  type PdfExtractor,
} from "../extraction/pdf-extractor";
import {
  isLastAttempt,
  type DocumentJobHandler,
  type JobAttempt,
  type JobQueue,
} from "../jobs/job-queue";
import { StorageNotFoundError, type FileStorage } from "../storage/file-storage";
import {
  EXTRACTION_FAILURE_MESSAGES,
  FAILURE_MESSAGES,
  tooManyPagesMessage,
} from "./failure-messages";
import { describeError } from "./safe-error";

/**
 * Runs counted across every job for the document, including those a crashed
 * worker never finished. The queue's own retry limit resets when the
 * recovery sweep queues a fresh job; this does not, so a file that kills the
 * worker every time cannot loop forever.
 */
export const MAX_PROCESSING_ATTEMPTS = 6;

export interface DocumentProcessorDeps {
  db: DatabaseClient;
  storage: FileStorage;
  extractor: PdfExtractor;
  logger: Logger;
  limits: ExtractionLimits;
  chunking: ChunkingOptions;
  /** Queues the embedding of the saved chunks, in the same transaction (Phase 7). */
  queue: Pick<JobQueue, "enqueueEmbedding">;
}

/**
 * One job: PDF file -> pages of text -> cleaned text -> chunks -> database.
 *
 * Outcomes:
 * - success: chunks saved, status EXTRACTED and the embedding job queued, in
 *   one transaction;
 * - permanent failure (bad file, scanned, missing file): status FAILED with a
 *   readable message, and the job completes, so it is not retried;
 * - temporary fault (database or disk trouble, worker shutting down): the
 *   handler throws and the queue retries with backoff; on the last attempt
 *   the document is marked FAILED instead, so it never stays "processing";
 * - nothing to do (deleted, already done): the job completes quietly.
 *
 * Logs carry ids, counts and reasons, never document text.
 */
export function createDocumentProcessor(deps: DocumentProcessorDeps): DocumentJobHandler {
  const { db, storage, extractor, limits, chunking, queue } = deps;
  const settings = chunkingRecord(chunking);

  return async ({ documentId }, attempt) => {
    const log = deps.logger.child({ documentId, retry: attempt.retryCount });
    const started = Date.now();

    const claimed = await claimDocumentForProcessing(db, documentId);
    if (!claimed) {
      log.info("nothing to process: document deleted or no longer waiting");
      return;
    }
    if (claimed.processingAttempts > MAX_PROCESSING_ATTEMPTS) {
      log.error({ attempts: claimed.processingAttempts }, "giving up: too many attempts");
      await markDocumentFailed(db, documentId, FAILURE_MESSAGES.gaveUp);
      return;
    }

    try {
      const data = await readAll(storage, claimed.storageKey);
      const pdf = await extractor.extract(data, limits, { signal: attempt.signal });

      const pages = pdf.pages.map((page) => ({
        pageNumber: page.pageNumber,
        text: cleanText(page.text),
      }));
      const textLayer = inspectTextLayer(pages.map((page) => page.text));
      if (textLayer.looksScanned) {
        log.warn({ pageCount: pdf.pageCount, emptyPages: textLayer.emptyPages }, "no text layer");
        await markDocumentFailed(db, documentId, FAILURE_MESSAGES.scanned, {
          pageCount: pdf.pageCount,
        });
        return;
      }

      const chunks = chunkPages(pages, chunking);
      const result = await saveExtraction(
        db,
        documentId,
        {
          pageCount: pdf.pageCount,
          chunkingSettings: { ...settings },
          chunks: chunks.map((chunk) => ({
            chunkIndex: chunk.index,
            pageNumber: chunk.pageNumber,
            content: chunk.text,
            startOffset: chunk.start,
            endOffset: chunk.end,
            length: chunk.length,
            overlap: chunk.overlap,
          })),
        },
        async (tx) => {
          await queue.enqueueEmbedding(documentId, tx);
        },
      );
      log.info(
        {
          result,
          pageCount: pdf.pageCount,
          emptyPages: textLayer.emptyPages,
          chunks: chunks.length,
          ms: Date.now() - started,
        },
        result === "saved" ? "document text extracted" : "extraction discarded",
      );
    } catch (error) {
      await handleFailure(error, documentId, attempt, log);
    }
  };

  async function handleFailure(
    error: unknown,
    documentId: string,
    attempt: JobAttempt,
    log: Logger,
  ): Promise<void> {
    if (error instanceof PdfExtractionError) {
      // The file itself is the problem: the same failure every time.
      log.warn({ reason: error.reason, detail: error.detail }, "pdf rejected");
      const message =
        error.reason === "too_many_pages"
          ? tooManyPagesMessage(limits.maxPages)
          : EXTRACTION_FAILURE_MESSAGES[error.reason];
      await markDocumentFailed(db, documentId, message);
      return;
    }
    if (error instanceof StorageNotFoundError) {
      // Deleted meanwhile (the row goes first, then the file): nothing to
      // mark, markDocumentFailed finds no row. Otherwise the file is lost.
      const marked = await markDocumentFailed(db, documentId, FAILURE_MESSAGES.fileMissing);
      log.warn({ marked }, marked ? "stored file missing" : "document deleted during processing");
      return;
    }
    if (error instanceof ExtractionAbortedError) {
      // Shutdown or expiry: the document stays PROCESSING and the job runs
      // again (now, or via the recovery sweep).
      log.info("processing interrupted");
      throw error;
    }
    if (isLastAttempt(attempt)) {
      log.error({ error: describeError(error) }, "processing failed, no retries left");
      await markDocumentFailed(db, documentId, FAILURE_MESSAGES.gaveUp);
      return;
    }
    const described = describeError(error);
    log.warn({ error: described }, "processing failed, will retry");
    // The queue stores the thrown error with the job: rethrow a summary, not
    // the original, whose message could quote document text.
    const name = typeof described["name"] === "string" ? described["name"] : "unknown";
    const code = typeof described["code"] === "string" ? ` ${described["code"]}` : "";
    throw new Error(`temporary processing failure: ${name}${code}`);
  }
}

async function readAll(storage: FileStorage, key: string): Promise<Uint8Array> {
  const parts: Buffer[] = [];
  for await (const part of await storage.read(key)) parts.push(Buffer.from(part as Uint8Array));
  return Buffer.concat(parts);
}
