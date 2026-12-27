import type { ExtractedPdf, ExtractionFailure, ExtractionLimits } from "./pdf-extractor";

/** Parent → worker thread: one file. */
export interface ExtractRequest {
  data: Uint8Array;
  limits: Omit<ExtractionLimits, "timeoutMs">;
}

/** Worker thread → parent: the result, or why the file is bad. */
export type ExtractReply =
  { ok: true; result: ExtractedPdf } | { ok: false; reason: ExtractionFailure; detail: string };
