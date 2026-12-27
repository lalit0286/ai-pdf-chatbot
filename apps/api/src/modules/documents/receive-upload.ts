import { PDF_MIME_TYPE } from "@pdf-chat/shared";
import busboy, { type Busboy, type FileInfo } from "busboy";
import type { Request } from "express";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Logger } from "pino";
import type { FileStorage } from "../../storage/file-storage";
import { AppError } from "../../utils/app-error";
import { cleanFilename, originalFilename } from "./filename";
import { InvalidPdfError, PdfCheck } from "./pdf-check";

/** The multipart field that carries the file. */
export const UPLOAD_FIELD = "file";

export interface ReceivedUpload {
  storageKey: string;
  fileSize: number;
  filename: string;
  originalFilename: string;
  mimeType: string;
}

/** The client went away mid-upload. Nothing is left behind; nobody is listening. */
export class UploadAbortedError extends AppError {
  constructor() {
    super("BAD_REQUEST", "The upload was cancelled.");
    this.name = "UploadAbortedError";
  }
}

export interface ReceiveUploadOptions {
  storage: FileStorage;
  maxBytes: number;
  /** A fresh, server-generated storage key. */
  newStorageKey: () => string;
  logger: Logger;
}

function formatMegabytes(bytes: number): string {
  return `${Math.round((bytes / 1024 ** 2) * 10) / 10} MB`;
}

function toAppError(error: unknown, maxBytes: number): Error {
  if (!(error instanceof InvalidPdfError)) {
    return error instanceof Error ? error : new Error(String(error));
  }
  const detail = [{ path: UPLOAD_FIELD, message: error.reason }];
  switch (error.reason) {
    case "too_large":
      return new AppError(
        "PAYLOAD_TOO_LARGE",
        `The file is larger than the ${formatMegabytes(maxBytes)} limit.`,
        detail,
      );
    case "empty":
      return new AppError("INVALID_FILE", "The file is empty.", detail);
    case "not_pdf":
      return new AppError("INVALID_FILE", "The file is not a PDF.", detail);
    case "truncated":
      return new AppError(
        "INVALID_FILE",
        "The PDF looks incomplete. It may not have finished downloading or saving.",
        detail,
      );
  }
}

/**
 * Streams the one PDF in a multipart request into storage: never more than a
 * stream buffer of it in memory. Resolves once the file is stored under a
 * new key; the caller then records it, or deletes it if that fails.
 *
 * On any failure (bad request, not a PDF, too large, client gone) the partial
 * or finished file is removed before this rejects, so a rejected upload
 * leaves nothing in storage.
 */
export function receivePdfUpload(
  req: Request,
  { storage, maxBytes, newStorageKey, logger }: ReceiveUploadOptions,
): Promise<ReceivedUpload> {
  return new Promise((resolve, reject) => {
    let parser: Busboy;
    try {
      parser = busboy({
        headers: req.headers,
        defParamCharset: "utf8",
        // Keep any directory part, so originalFilename is what was sent;
        // cleanFilename strips it for display.
        preservePath: true,
        limits: {
          files: 1,
          // One byte more than allowed, so PdfCheck sees the excess and rejects.
          fileSize: maxBytes + 1,
          fields: 10,
          fieldSize: 1024,
          parts: 11,
          headerPairs: 20,
        },
      });
    } catch {
      reject(new AppError("BAD_REQUEST", "Send the file as multipart/form-data."));
      return;
    }

    const abort = new AbortController();
    let saving: Promise<ReceivedUpload> | null = null;
    let parsed = false;
    let settled = false;

    function cleanUp(): void {
      req.unpipe(parser);
      req.off("close", onRequestClose);
      // Discard the rest of the body rather than parse it.
      req.resume();
    }

    function fail(error: unknown): void {
      if (settled) return;
      settled = true;
      cleanUp();
      abort.abort();
      const pending = saving ?? Promise.resolve(null);
      void pending
        .then(
          // Stored completely before the failure (say, a second file after it):
          // remove it, since no row will point at it.
          (saved) => saved && storage.delete(saved.storageKey),
          () => undefined, // save() already removed its partial file
        )
        .catch((error: unknown) => {
          logger.error({ err: error }, "failed to remove a rejected upload");
        })
        .finally(() => reject(toAppError(error, maxBytes)));
    }

    function finishIfDone(): void {
      if (settled || !parsed) return;
      if (!saving) {
        fail(new AppError("BAD_REQUEST", `Attach a PDF in the "${UPLOAD_FIELD}" field.`));
        return;
      }
      saving.then(
        (saved) => {
          if (settled) return;
          settled = true;
          cleanUp();
          resolve(saved);
        },
        (error: unknown) => fail(error),
      );
    }

    function onRequestClose(): void {
      if (!req.complete) fail(new UploadAbortedError());
    }

    function onFile(field: string, file: Readable, info: FileInfo): void {
      if (field !== UPLOAD_FIELD) {
        file.resume();
        fail(new AppError("BAD_REQUEST", `Attach a PDF in the "${UPLOAD_FIELD}" field.`));
        return;
      }
      // The declared type: what the browser says. The signature check below
      // is what actually confirms it.
      if (info.mimeType.toLowerCase() !== PDF_MIME_TYPE) {
        file.resume();
        fail(new AppError("UNSUPPORTED_MEDIA_TYPE", "Only PDF files can be uploaded."));
        return;
      }
      const check = new PdfCheck(maxBytes);
      // Errors travel to `check`, and from there to save().
      pipeline(file, check).catch(() => undefined);

      const storageKey = newStorageKey();
      saving = storage.save(storageKey, check, { signal: abort.signal }).then((fileSize) => ({
        storageKey,
        fileSize,
        filename: cleanFilename(info.filename ?? ""),
        originalFilename: originalFilename(info.filename ?? ""),
        mimeType: PDF_MIME_TYPE,
      }));
      // Fail at once on a bad file, rather than after the rest of the body.
      saving.catch((error: unknown) => fail(error));
    }

    parser.on("file", onFile);
    parser.on("filesLimit", () => {
      fail(new AppError("BAD_REQUEST", "Upload one file per request."));
    });
    parser.on("partsLimit", () => fail(new AppError("BAD_REQUEST", "Too many form parts.")));
    parser.on("fieldsLimit", () => fail(new AppError("BAD_REQUEST", "Too many form fields.")));
    parser.on("error", () => fail(new AppError("BAD_REQUEST", "The upload is malformed.")));
    parser.on("close", () => {
      parsed = true;
      finishIfDone();
    });
    req.on("close", onRequestClose);
    req.pipe(parser);
  });
}
