import { PDF_MIME_TYPE, type DocumentDto } from "@pdf-chat/shared";
import { ApiError } from "@/lib/api-client";
import { formatBytes } from "./format";
import { UploadCancelledError, type UploadOptions } from "./upload-request";

export type UploadStatus = "queued" | "uploading" | "done" | "failed" | "cancelled";

export interface UploadItem {
  id: string;
  name: string;
  size: number;
  status: UploadStatus;
  /** 0 to 1 while uploading. */
  progress: number;
  error?: string;
  /** False when retrying cannot help (wrong type, too large). */
  retryable: boolean;
  document?: DocumentDto;
}

export type Uploader = (file: File, options: UploadOptions) => Promise<DocumentDto>;

export interface UploadQueueOptions {
  upload: Uploader;
  /** Uploads at a time. Each file is still its own request. */
  concurrency?: number;
  onUploaded?: (document: DocumentDto) => void;
}

/** The PDF check the browser can do, for instant feedback; the API decides. */
export function checkFile(file: File, maxBytes: number | undefined): string | null {
  const looksLikePdf =
    file.type === PDF_MIME_TYPE || (file.type === "" && /\.pdf$/i.test(file.name));
  if (!looksLikePdf) return "Not a PDF. Only PDF files can be uploaded.";
  if (file.size === 0) return "The file is empty.";
  if (maxBytes !== undefined && file.size > maxBytes) {
    return `Larger than the ${formatBytes(maxBytes)} limit.`;
  }
  return null;
}

/** Errors the API (or the network) gave, worded for the upload list. */
function describe(error: unknown): { message: string; retryable: boolean } {
  if (error instanceof ApiError) {
    const permanent = ["UNSUPPORTED_MEDIA_TYPE", "INVALID_FILE", "PAYLOAD_TOO_LARGE"];
    return { message: error.message, retryable: !permanent.includes(error.body.code) };
  }
  if (error instanceof Error) return { message: error.message, retryable: true };
  return { message: "The upload failed.", retryable: true };
}

/**
 * The files being uploaded on this page: a few at a time, each with its own
 * progress, cancel and retry. Plain TypeScript with subscribe/getSnapshot,
 * so React reads it through useSyncExternalStore and tests drive it directly.
 */
export class UploadQueue {
  private items: UploadItem[] = [];
  private readonly files = new Map<string, File>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly listeners = new Set<() => void>();
  private readonly concurrency: number;
  private counter = 0;
  private onUploaded: ((document: DocumentDto) => void) | undefined;
  private onCancelled: (() => void) | undefined;

  constructor(private readonly options: UploadQueueOptions) {
    this.concurrency = options.concurrency ?? 3;
    this.onUploaded = options.onUploaded;
  }

  /** Replaces the onUploaded callback; returns a function that unsets it. */
  setUploadedHandler(handler: (document: DocumentDto) => void): () => void {
    this.onUploaded = handler;
    return () => {
      if (this.onUploaded === handler) this.onUploaded = undefined;
    };
  }

  /**
   * Called when an upload in flight is cancelled. A cancel that comes after
   * the last byte was sent can be too late: the API may already have stored
   * the document, so the caller should refresh what it shows.
   */
  setCancelledHandler(handler: () => void): () => void {
    this.onCancelled = handler;
    return () => {
      if (this.onCancelled === handler) this.onCancelled = undefined;
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): readonly UploadItem[] => this.items;

  /** Queues files; those the browser can already tell are wrong fail at once. */
  add(files: Iterable<File>, maxBytes: number | undefined): void {
    const added: UploadItem[] = [];
    for (const file of files) {
      const id = `upload-${++this.counter}`;
      const problem = checkFile(file, maxBytes);
      this.files.set(id, file);
      added.push({
        id,
        name: file.name,
        size: file.size,
        status: problem ? "failed" : "queued",
        progress: 0,
        retryable: problem === null,
        ...(problem && { error: problem }),
      });
    }
    this.items = [...added.reverse(), ...this.items];
    this.emit();
    this.pump();
  }

  cancel(id: string): void {
    const item = this.find(id);
    if (item?.status === "queued") this.update(id, { status: "cancelled" });
    this.controllers.get(id)?.abort();
  }

  retry(id: string): void {
    const item = this.find(id);
    if (!item?.retryable || (item.status !== "failed" && item.status !== "cancelled")) return;
    this.update(id, { status: "queued", progress: 0, error: undefined });
    this.pump();
  }

  dismiss(id: string): void {
    this.cancel(id);
    this.files.delete(id);
    this.items = this.items.filter((item) => item.id !== id);
    this.emit();
  }

  /** Removes finished, failed and cancelled rows. */
  clearFinished(): void {
    for (const item of this.items) {
      if (item.status !== "queued" && item.status !== "uploading") this.files.delete(item.id);
    }
    this.items = this.items.filter((i) => i.status === "queued" || i.status === "uploading");
    this.emit();
  }

  /** Cancels everything in flight: for when the page goes away. */
  cancelAll(): void {
    for (const item of this.items) this.cancel(item.id);
  }

  private find(id: string): UploadItem | undefined {
    return this.items.find((item) => item.id === id);
  }

  private update(id: string, changes: Partial<UploadItem>): void {
    this.items = this.items.map((item) => (item.id === id ? { ...item, ...changes } : item));
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  private pump(): void {
    let active = this.items.filter((item) => item.status === "uploading").length;
    // Oldest first: items are stored newest first.
    for (const item of [...this.items].reverse()) {
      if (active >= this.concurrency) break;
      if (item.status !== "queued") continue;
      active++;
      void this.start(item.id);
    }
  }

  private async start(id: string): Promise<void> {
    const file = this.files.get(id);
    if (!file) return;
    const controller = new AbortController();
    this.controllers.set(id, controller);
    this.update(id, { status: "uploading", progress: 0 });
    try {
      const document = await this.options.upload(file, {
        signal: controller.signal,
        onProgress: (progress) => {
          if (this.find(id)?.status === "uploading") this.update(id, { progress });
        },
      });
      this.update(id, { status: "done", progress: 1, document });
      this.onUploaded?.(document);
    } catch (error) {
      if (error instanceof UploadCancelledError || controller.signal.aborted) {
        if (this.find(id)) this.update(id, { status: "cancelled", progress: 0 });
        this.onCancelled?.();
      } else {
        const { message, retryable } = describe(error);
        this.update(id, { status: "failed", error: message, retryable });
      }
    } finally {
      this.controllers.delete(id);
      this.pump();
    }
  }
}
