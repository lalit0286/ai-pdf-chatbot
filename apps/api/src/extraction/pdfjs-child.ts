/**
 * Runs as a short-lived child process (see pdfjs-extractor.ts): parses one PDF
 * with PDF.js and sends back the text, then exits. A separate process, not a
 * worker thread, so that a hostile file can exhaust only this process's
 * memory or time, and the parent can kill it.
 */
import { createRequire } from "node:module";
import path from "node:path";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import type { ExtractedPage, PdfMetadata } from "./pdf-extractor";
import { layoutPageText, type TextRun } from "./page-layout";
import type { ExtractReply, ExtractRequest } from "./pdfjs-protocol";

// Character maps (needed for many Chinese, Japanese and Korean PDFs) and the
// 14 standard fonts' metrics ship with pdfjs-dist; point PDF.js at them.
const pdfjsRoot = path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));

const isTextItem = (item: unknown): item is TextItem =>
  typeof item === "object" && item !== null && "str" in item && "transform" in item;

function stringField(info: unknown, key: string): string | undefined {
  if (typeof info !== "object" || info === null || !(key in info)) return undefined;
  const value: unknown = (info as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 500) : undefined;
}

/** Names PDF.js gives its exceptions; anything else from a bad file counts as corrupt. */
/** pdf.js types the transform matrix as any[]: read one entry as a number. */
function matrixValue(matrix: readonly unknown[], index: number): number {
  const value = matrix[index];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function failureOf(error: unknown): ExtractReply {
  const name = error instanceof Error ? error.name : "";
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  if (name === "PasswordException") return { ok: false, reason: "password_protected", detail };
  return { ok: false, reason: "corrupt", detail };
}

async function extract({ data, limits }: ExtractRequest): Promise<ExtractReply> {
  let task: ReturnType<typeof getDocument> | undefined;
  try {
    task = getDocument({
      // PDF.js insists on a plain Uint8Array (not a Buffer); this also copies.
      data: Uint8Array.from(data),
      // No XFA forms, no font loading into a DOM, no fetching anything.
      // (PDF.js 6 has no eval-based font compilation left at all: the code path
      // behind CVE-2024-4367 and its isEvalSupported switch were removed.)
      enableXfa: false,
      disableFontFace: true,
      useSystemFonts: false,
      cMapUrl: `${pdfjsRoot}/cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${pdfjsRoot}/standard_fonts/`,
      // Errors only: warnings could be noisy, and logs never get document text.
      verbosity: 0,
    });
    // PDF.js never runs JavaScript embedded in a PDF: that needs its viewer's
    // scripting sandbox, which is not loaded here.
    const pdf = await task.promise;
    if (pdf.numPages > limits.maxPages) {
      return {
        ok: false,
        reason: "too_many_pages",
        detail: `${pdf.numPages} pages, limit ${limits.maxPages}`,
      };
    }
    const { info } = await pdf.getMetadata().catch(() => ({ info: undefined }));
    const metadata: PdfMetadata = {
      ...(stringField(info, "Title") && { title: stringField(info, "Title") }),
      ...(stringField(info, "Author") && { author: stringField(info, "Author") }),
      ...(stringField(info, "Producer") && { producer: stringField(info, "Producer") }),
      ...(stringField(info, "PDFFormatVersion") && {
        pdfVersion: stringField(info, "PDFFormatVersion"),
      }),
    };

    const pages: ExtractedPage[] = [];
    let totalChars = 0;
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent();
      const runs: TextRun[] = content.items.filter(isTextItem).map((item) => ({
        text: item.str,
        x: matrixValue(item.transform, 4),
        y: matrixValue(item.transform, 5),
        width: item.width,
        height: item.height || Math.abs(matrixValue(item.transform, 3)),
        endOfLine: item.hasEOL,
      }));
      const text = layoutPageText(runs);
      totalChars += text.length;
      if (totalChars > limits.maxTextChars) {
        return {
          ok: false,
          reason: "too_much_text",
          detail: `more than ${limits.maxTextChars} characters by page ${pageNumber}`,
        };
      }
      pages.push({ pageNumber, text });
      page.cleanup();
    }
    return { ok: true, result: { pageCount: pdf.numPages, pages, metadata } };
  } catch (error) {
    return failureOf(error);
  } finally {
    await task?.destroy();
  }
}

process.once("message", (request: ExtractRequest) => {
  void extract(request).then((reply) => {
    // Exit once the reply is out: one file per process.
    process.send?.(reply, () => process.exit(0));
  });
});
