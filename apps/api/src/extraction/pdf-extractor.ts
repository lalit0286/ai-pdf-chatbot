/**
 * Text extraction, independent of the PDF library behind it. Processing code
 * depends only on this file.
 */

export interface ExtractedPage {
  /** 1-based. */
  pageNumber: number;
  /** Raw text, lines separated by "\n" and paragraphs by "\n\n". Not cleaned. */
  text: string;
}

export interface PdfMetadata {
  title?: string;
  author?: string;
  producer?: string;
  pdfVersion?: string;
}

export interface ExtractedPdf {
  pageCount: number;
  pages: ExtractedPage[];
  metadata: PdfMetadata;
}

export interface ExtractionLimits {
  /** More pages than this: refused before any page is read. */
  maxPages: number;
  /** Wall-clock limit for the whole file. */
  timeoutMs: number;
  /** Total extracted characters allowed. */
  maxTextChars: number;
}

/**
 * Why a PDF could not be extracted. All of these are permanent: the same file
 * fails the same way every time, so retrying is pointless.
 */
export type ExtractionFailure =
  "corrupt" | "password_protected" | "too_many_pages" | "timeout" | "too_much_text" | "too_complex";

export class PdfExtractionError extends Error {
  constructor(
    readonly reason: ExtractionFailure,
    /** For the logs only: never shown to users. Never contains document text. */
    readonly detail: string,
  ) {
    super(`PDF extraction failed: ${reason}`);
    this.name = "PdfExtractionError";
  }
}

export interface PdfExtractor {
  /**
   * Extracts the text of every page. Rejects with PdfExtractionError for a
   * bad file; any other rejection is an unexpected (possibly temporary) fault.
   * Aborting `signal` (worker shutdown) stops the work and rejects with
   * ExtractionAbortedError.
   */
  extract(
    data: Uint8Array,
    limits: ExtractionLimits,
    options?: { signal?: AbortSignal },
  ): Promise<ExtractedPdf>;
}

/** The caller gave up (worker shutdown, job expired): not the file's fault. */
export class ExtractionAbortedError extends Error {
  constructor() {
    super("PDF extraction was stopped before it finished");
    this.name = "ExtractionAbortedError";
  }
}
