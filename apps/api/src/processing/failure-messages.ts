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
