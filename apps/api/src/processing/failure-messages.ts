import type { ExtractionFailure } from "../extraction/pdf-extractor";

/**
 * What the user reads on a failed document. Safe to show: no file paths, no
 * library messages, no document text. The technical detail goes to the logs.
 */
export const EXTRACTION_FAILURE_MESSAGES: Record<ExtractionFailure, string> = {
  corrupt: "This file couldn't be read as a PDF. It may be damaged or not really a PDF.",
  password_protected: "This PDF is password-protected. Remove the password, then upload it again.",
  too_many_pages: "This PDF has too many pages to process.",
  timeout: "This PDF took too long to read. It may be very large or unusually complex.",
  too_much_text: "This PDF contains more text than can be processed.",
  too_complex: "This PDF is too complex to read safely.",
};

export const FAILURE_MESSAGES = {
  scanned:
    "This PDF seems to contain scanned images with no text layer. Text recognition (OCR) isn't supported yet.",
  fileMissing: "The uploaded file is missing. Please delete this document and upload it again.",
  gaveUp: "Processing failed several times. Please try again later.",
} as const;

export const tooManyPagesMessage = (max: number) =>
  `This PDF has more than ${max.toLocaleString("en-US")} pages, the most that can be processed.`;

/** Failures while embedding (Phase 7). Stored passages are kept unless the message says otherwise. */
export const EMBEDDING_FAILURE_MESSAGES = {
  quota:
    "The embedding service's usage quota is used up. The passages embedded so far are kept: retry later and only the rest will be sent.",
  unavailable:
    "The embedding service was unavailable or kept limiting requests. The passages embedded so far are kept: please retry later.",
  configuration:
    "Embedding failed because of a configuration problem on the server. Please contact the administrator, then retry.",
  inputTooLong:
    "Some passages were too long for the embedding model. Retry to split the text again with the current settings.",
  gaveUp: "Embedding failed several times. Please try again later.",
  noChunks: "No text passages were found to embed. Retry to extract the text again.",
  ollamaUnavailable:
    "Ollama, which embeds documents on this computer, could not be reached. Start Ollama, then retry: the passages embedded so far are kept.",
} as const;

/** The embedding model is not downloaded into the local Ollama. */
export const modelNotDownloadedMessage = (model: string) =>
  `The embedding model isn't downloaded. Run "ollama pull ${model}" on this computer, then retry.`;
