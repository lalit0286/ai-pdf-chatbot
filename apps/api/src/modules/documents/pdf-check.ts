import { Transform, type TransformCallback } from "node:stream";

export type InvalidPdfReason = "empty" | "not_pdf" | "truncated" | "too_large";

export class InvalidPdfError extends Error {
  constructor(readonly reason: InvalidPdfReason) {
    super(`Upload rejected: ${reason}`);
    this.name = "InvalidPdfError";
  }
}

const SIGNATURE = Buffer.from("%PDF-");
const END_MARKER = Buffer.from("%%EOF");
/** The end-of-file marker must be in this many final bytes (trailing whitespace is common). */
const TAIL_BYTES = 1024;

/**
 * Passes the upload through unchanged while checking it, so it never has to be
 * held in memory:
 * - more than `maxBytes` → fails at once, mid-stream;
 * - does not start with %PDF- → fails as soon as the first 5 bytes are in;
 * - empty, or no %%EOF near the end (cut short) → fails at the end.
 *
 * This is a quick sanity check, not parsing: a file can pass and still be a
 * broken PDF. Phase 5's extraction finds those.
 */
export class PdfCheck extends Transform {
  private bytes = 0;
  private head = Buffer.alloc(0);
  private tail = Buffer.alloc(0);

  constructor(private readonly maxBytes: number) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    this.bytes += chunk.length;
    if (this.bytes > this.maxBytes) {
      done(new InvalidPdfError("too_large"));
      return;
    }
    if (this.head.length < SIGNATURE.length) {
      this.head = Buffer.concat([this.head, chunk]).subarray(0, SIGNATURE.length);
      if (this.head.length === SIGNATURE.length && !this.head.equals(SIGNATURE)) {
        done(new InvalidPdfError("not_pdf"));
        return;
      }
    }
    this.tail = Buffer.concat([this.tail, chunk]).subarray(-TAIL_BYTES);
    done(null, chunk);
  }

  override _flush(done: TransformCallback): void {
    if (this.bytes === 0) done(new InvalidPdfError("empty"));
    else if (!this.head.equals(SIGNATURE)) done(new InvalidPdfError("not_pdf"));
    else if (!this.tail.includes(END_MARKER)) done(new InvalidPdfError("truncated"));
    else done();
  }
}
