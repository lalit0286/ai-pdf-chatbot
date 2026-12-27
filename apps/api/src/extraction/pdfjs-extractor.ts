import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ExtractionAbortedError,
  PdfExtractionError,
  type ExtractedPdf,
  type ExtractionLimits,
  type PdfExtractor,
} from "./pdf-extractor";
import type { ExtractReply, ExtractRequest } from "./pdfjs-protocol";

export interface PdfjsExtractorOptions {
  /** Heap limit of the process parsing one file. */
  memoryLimitMb: number;
  /**
   * Tests only: a different child script, to prove that a child which runs
   * out of memory or never answers is contained.
   */
  childScriptPath?: string;
}

/**
 * The child script: compiled JavaScript next to the bundle in production
 * (dist/pdfjs-child.js, also found from dist/scripts/), or the TypeScript
 * source in development and tests, loaded through tsx.
 */
function childScript(): { path: string; execArgv: string[] } {
  for (const candidate of ["./pdfjs-child.js", "../pdfjs-child.js"]) {
    const path = fileURLToPath(new URL(candidate, import.meta.url));
    if (existsSync(path)) return { path, execArgv: [] };
  }
  return {
    path: fileURLToPath(new URL("./pdfjs-child.ts", import.meta.url)),
    execArgv: ["--import", "tsx"],
  };
}

/**
 * Extracts text with PDF.js (Mozilla, Apache-2.0), one short-lived child
 * process per file. Every PDF is treated as hostile:
 *
 * - its own process with its own heap limit: a decompression bomb that
 *   exhausts memory kills that process only. (A worker thread is not enough:
 *   V8 can abort the whole process when a thread's heap runs out, which the
 *   tests reproduced.)
 * - a hard time limit, enforced by SIGKILL from here, so even an infinite
 *   synchronous loop inside PDF.js cannot hold the job;
 * - page and text limits, checked inside the child as it goes;
 * - no embedded JavaScript, no XFA, no network or system-font loading.
 *
 * The child's output is discarded: it is never logged, so no document text
 * can reach the logs through it.
 */
export class PdfjsExtractor implements PdfExtractor {
  constructor(private readonly options: PdfjsExtractorOptions) {}

  extract(
    data: Uint8Array,
    limits: ExtractionLimits,
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<ExtractedPdf> {
    if (signal?.aborted) return Promise.reject(new ExtractionAbortedError());
    const { path, execArgv } = this.options.childScriptPath
      ? { path: this.options.childScriptPath, execArgv: [] }
      : childScript();
    const child = fork(path, [], {
      execArgv: [...execArgv, `--max-old-space-size=${this.options.memoryLimitMb}`],
      // Structured clone over IPC, so the bytes travel as bytes, not JSON.
      serialization: "advanced",
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      // Only what Node needs: no secrets from the parent's environment.
      env: { PATH: process.env["PATH"] ?? "", NODE_ENV: process.env["NODE_ENV"] ?? "production" },
    });

    return new Promise<ExtractedPdf>((resolve, reject) => {
      let settled = false;
      const settle = (outcome: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        outcome();
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      };

      const timer = setTimeout(() => {
        settle(() =>
          reject(new PdfExtractionError("timeout", `no result within ${limits.timeoutMs} ms`)),
        );
      }, limits.timeoutMs);

      const onAbort = () => settle(() => reject(new ExtractionAbortedError()));
      signal?.addEventListener("abort", onAbort, { once: true });

      child.once("message", (reply: ExtractReply) => {
        settle(() =>
          reply.ok
            ? resolve(reply.result)
            : reject(new PdfExtractionError(reply.reason, reply.detail)),
        );
      });
      child.once("error", (error) => settle(() => reject(error)));
      child.once("exit", (code, signal) => {
        settle(() => {
          // V8 aborts (SIGABRT, or exit code 134) when the heap limit is hit.
          if (signal === "SIGABRT" || code === 134) {
            reject(new PdfExtractionError("too_complex", "extraction process ran out of memory"));
          } else {
            reject(new Error(`extraction process exited early (code ${code}, signal ${signal})`));
          }
        });
      });

      const request: ExtractRequest = {
        // A plain Uint8Array: a Buffer would arrive as a Buffer, which PDF.js refuses.
        data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
        limits: { maxPages: limits.maxPages, maxTextChars: limits.maxTextChars },
      };
      child.send(request);
    });
  }
}
