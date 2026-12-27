import {
  chunkListQuerySchema,
  documentListQuerySchema,
  type DocumentResponse,
} from "@pdf-chat/shared";
import { create as contentDisposition } from "content-disposition";
import { Router, type Request, type Response } from "express";
import { pipeline } from "node:stream/promises";
import type { Env } from "../../config/env";
import { uploadRateLimit } from "../../middleware/rate-limit";
import { currentUserId, requireAuth } from "../../middleware/require-auth";
import type { AccessTokens } from "../auth/access-tokens";
import { StorageNotFoundError, type ByteRange, type FileStorage } from "../../storage/file-storage";
import { AppError } from "../../utils/app-error";
import {
  newStorageKey,
  quotaExceeded,
  toDocumentDto,
  type DocumentsService,
} from "./documents.service";
import { receivePdfUpload } from "./receive-upload";

/** Room for multipart boundaries and part headers around the file itself. */
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

export interface DocumentsRouterOptions {
  env: Env;
  documents: DocumentsService;
  storage: FileStorage;
  accessTokens: AccessTokens;
}

function declaredLength(req: Request): number | null {
  const header = req.get("content-length");
  if (!header || !/^\d+$/.test(header)) return null;
  return Number(header);
}

/** The single byte range to send, or undefined for the whole file. */
function requestedRange(
  req: Request,
  res: Response,
  size: number,
  etag: string,
): ByteRange | undefined {
  if (!req.get("range") || size === 0) return undefined;
  // If-Range: send a range only of the version the client already has.
  const ifRange = req.get("if-range");
  if (ifRange && ifRange !== etag) return undefined;

  const ranges = req.range(size, { combine: true });
  if (ranges === -1) {
    res.set("Content-Range", `bytes */${size}`);
    throw new AppError("RANGE_NOT_SATISFIABLE", "The requested range is outside the file.");
  }
  // Malformed (-2), not bytes, or several ranges: ignoring Range and sending
  // the whole file is always allowed (RFC 9110 §14.2).
  if (ranges === -2 || ranges === undefined || ranges.type !== "bytes" || ranges.length !== 1) {
    return undefined;
  }
  return ranges[0];
}

export function documentsRouter({
  env,
  documents,
  storage,
  accessTokens,
}: DocumentsRouterOptions): Router {
  const router = Router();

  // An upload that is refused (401, 413, 415, …) is answered while the
  // client may still be sending. Closing the connection afterwards stops it,
  // instead of reading and discarding the rest of a large file. The cost, a
  // new connection per upload, is small next to the upload itself.
  router.post("/", (_req, res, next) => {
    res.set("Connection", "close");
    next();
  });

  // Authentication first: nothing reads the body of an anonymous request.
  router.use(requireAuth(accessTokens));
  router.use((_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  });

  router.post("/", uploadRateLimit(env), async (req, res) => {
    const userId = currentUserId(req);
    // Cheap checks before a byte of the body is read. Neither is the real
    // limit: the stream check and the quota transaction are.
    const length = declaredLength(req);
    if (length !== null) {
      if (length > env.UPLOAD_MAX_BYTES + MULTIPART_OVERHEAD_BYTES) {
        throw new AppError("PAYLOAD_TOO_LARGE", "The file is larger than the upload limit.");
      }
      const { usedBytes } = await documents.usage(userId);
      const fileAtLeast = Math.max(1, length - MULTIPART_OVERHEAD_BYTES);
      if (usedBytes + fileAtLeast > env.USER_STORAGE_QUOTA_BYTES) {
        throw quotaExceeded(env.USER_STORAGE_QUOTA_BYTES);
      }
    }

    const upload = await receivePdfUpload(req, {
      storage,
      maxBytes: env.UPLOAD_MAX_BYTES,
      newStorageKey,
      logger: req.log,
    });
    const body: DocumentResponse = { document: await documents.record(userId, upload, req.log) };
    res.status(201).location(`/api/documents/${body.document.id}`).json(body);
  });

  router.get("/", async (req, res) => {
    res.json(await documents.list(currentUserId(req), documentListQuerySchema.parse(req.query)));
  });

  router.get("/:id", async (req, res) => {
    const document = await documents.find(currentUserId(req), req.params.id);
    const body: DocumentResponse = { document: toDocumentDto(document) };
    res.json(body);
  });

  /**
   * The PDF itself, to its owner only. `?download=1` asks for an attachment;
   * otherwise inline, for the preview. Needs the Bearer header like every
   * route here, so the token never goes in a URL: the web app fetches the
   * bytes and shows them from a blob: URL.
   */
  router.get("/:id/file", async (req, res) => {
    const document = await documents.find(currentUserId(req), req.params.id);
    const size = document.fileSize;
    // The file under an ID never changes: the ID is a fine strong validator.
    const etag = `"${document.id}"`;
    const range = requestedRange(req, res, size, etag);

    let stream;
    try {
      stream = await storage.read(document.storageKey, range);
    } catch (error) {
      if (!(error instanceof StorageNotFoundError)) throw error;
      req.log.error(
        { documentId: document.id, storageKey: document.storageKey },
        "document row has no stored file",
      );
      throw new AppError("NOT_FOUND", "The file for this document is missing.");
    }

    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": contentDisposition(document.filename, {
        type: req.query.download === "1" ? "attachment" : "inline",
      }),
      "Accept-Ranges": "bytes",
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
      // Should a browser ever render this response as a page, it gets no
      // scripts, no same-origin access and no subresources.
      "Content-Security-Policy": "default-src 'none'; sandbox",
    });
    if (range) {
      res.status(206);
      res.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
      res.set("Content-Length", String(range.end - range.start + 1));
    } else {
      res.set("Content-Length", String(size));
    }

    if (req.method === "HEAD") {
      stream.destroy();
      res.end();
      return;
    }
    try {
      await pipeline(stream, res);
    } catch (error) {
      // The client closing the tab or cancelling a range request is routine.
      if (res.destroyed || req.destroyed) return;
      throw error;
    }
  });

  /**
   * Queues a failed document for another attempt: 202, as the work happens
   * later. Owner only (404 otherwise); 409 unless it failed. Calling it again
   * while the document is queued or processing is a harmless 202.
   */
  router.post("/:id/retry", async (req, res) => {
    const body: DocumentResponse = {
      document: await documents.retry(currentUserId(req), req.params.id, req.log),
    };
    res.status(202).json(body);
  });

  /** The chunks made from the document's text, in order, for its owner. */
  router.get("/:id/chunks", async (req, res) => {
    res.json(
      await documents.chunks(
        currentUserId(req),
        req.params.id,
        chunkListQuerySchema.parse(req.query),
      ),
    );
  });

  router.delete("/:id", async (req, res) => {
    await documents.remove(currentUserId(req), req.params.id, req.log);
    res.status(204).end();
  });

  return router;
}
