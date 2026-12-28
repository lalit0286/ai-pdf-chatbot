import type { DocumentDto } from "@pdf-chat/shared";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-client";
import { checkFile, UploadQueue, type Uploader } from "./upload-queue";
import { UploadCancelledError } from "./upload-request";

const pdf = (name: string, size = 10) =>
  new File([new Uint8Array(size)], name, { type: "application/pdf" });

const documentFor = (name: string): DocumentDto => ({
  id: "0193f1a2-0000-7000-8000-000000000001",
  filename: name,
  mimeType: "application/pdf",
  fileSize: 10,
  status: "PENDING",
  pageCount: null,
  processingError: null,
  embeddedAt: null,
  needsReindex: false,
  createdAt: "2026-12-27T00:00:00.000Z",
  updatedAt: "2026-12-27T00:00:00.000Z",
});

/** An uploader whose uploads finish only when the test says so. */
function controllable() {
  const pending = new Map<string, { resolve: () => void; reject: (e: unknown) => void }>();
  const upload = vi.fn<Uploader>(
    (file, { signal }) =>
      new Promise((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new UploadCancelledError()));
        pending.set(file.name, {
          resolve: () => resolve(documentFor(file.name)),
          reject,
        });
      }),
  );
  return { upload, pending };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const statuses = (queue: UploadQueue) =>
  Object.fromEntries(queue.getSnapshot().map((item) => [item.name, item.status]));

describe("checkFile", () => {
  it("accepts a PDF, and a .pdf the system gave no type", () => {
    expect(checkFile(pdf("a.pdf"), 100)).toBeNull();
    expect(checkFile(new File(["x"], "a.PDF", { type: "" }), 100)).toBeNull();
  });

  it("rejects other types, empty files and files over the limit", () => {
    expect(checkFile(new File(["x"], "a.png", { type: "image/png" }), 100)).toMatch(/Not a PDF/);
    expect(checkFile(new File(["x"], "a.txt", { type: "" }), 100)).toMatch(/Not a PDF/);
    expect(checkFile(pdf("a.pdf", 0), 100)).toMatch(/empty/);
    expect(checkFile(pdf("a.pdf", 2048), 1024)).toMatch(/Larger than the 1 KB limit/);
  });
});

describe("UploadQueue", () => {
  it("uploads a few at a time, in order, and starts the next as one finishes", async () => {
    const { upload, pending } = controllable();
    const onUploaded = vi.fn();
    const queue = new UploadQueue({ upload, concurrency: 2, onUploaded });
    queue.add([pdf("1.pdf"), pdf("2.pdf"), pdf("3.pdf")], 100);

    expect(statuses(queue)).toEqual({
      "1.pdf": "uploading",
      "2.pdf": "uploading",
      "3.pdf": "queued",
    });
    pending.get("1.pdf")?.resolve();
    await flush();
    expect(statuses(queue)).toEqual({
      "1.pdf": "done",
      "2.pdf": "uploading",
      "3.pdf": "uploading",
    });
    expect(onUploaded).toHaveBeenCalledWith(documentFor("1.pdf"));
  });

  it("fails files the browser can reject without sending them", () => {
    const { upload } = controllable();
    const queue = new UploadQueue({ upload });
    queue.add([new File(["x"], "notes.txt", { type: "text/plain" })], 100);
    expect(queue.getSnapshot()[0]).toMatchObject({ status: "failed", retryable: false });
    expect(upload).not.toHaveBeenCalled();
  });

  it("cancels an upload in flight or in the queue, and retries it", async () => {
    const { upload, pending } = controllable();
    const queue = new UploadQueue({ upload, concurrency: 1 });
    const onCancelled = vi.fn();
    queue.setCancelledHandler(onCancelled);
    queue.add([pdf("1.pdf"), pdf("2.pdf")], 100);

    queue.cancel(queue.getSnapshot().find((i) => i.name === "2.pdf")?.id ?? "");
    queue.cancel(queue.getSnapshot().find((i) => i.name === "1.pdf")?.id ?? "");
    await flush();
    expect(statuses(queue)).toEqual({ "1.pdf": "cancelled", "2.pdf": "cancelled" });

    // Only the one in flight could have reached the API.
    expect(onCancelled).toHaveBeenCalledTimes(1);

    queue.retry(queue.getSnapshot().find((i) => i.name === "1.pdf")?.id ?? "");
    expect(statuses(queue)["1.pdf"]).toBe("uploading");
    pending.get("1.pdf")?.resolve();
    await flush();
    expect(statuses(queue)["1.pdf"]).toBe("done");
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it("shows the API's message, and allows retry only when it can help", async () => {
    const { upload, pending } = controllable();
    const queue = new UploadQueue({ upload });
    queue.add([pdf("fake.pdf"), pdf("flaky.pdf")], 100);
    pending.get("fake.pdf")?.reject(
      new ApiError(422, {
        code: "INVALID_FILE",
        message: "The file is not a PDF.",
        requestId: "r",
      }),
    );
    pending.get("flaky.pdf")?.reject(new Error("The upload failed."));
    await flush();
    const [flaky, fake] = queue.getSnapshot();
    expect(fake).toMatchObject({
      status: "failed",
      error: "The file is not a PDF.",
      retryable: false,
    });
    expect(flaky).toMatchObject({ status: "failed", retryable: true });
  });

  it("reports progress and notifies subscribers", async () => {
    const listener = vi.fn();
    let report: ((fraction: number) => void) | undefined;
    const queue = new UploadQueue({
      upload: (_file, { onProgress }) => {
        report = onProgress;
        return new Promise(() => undefined);
      },
    });
    queue.subscribe(listener);
    queue.add([pdf("a.pdf")], 100);
    report?.(0.5);
    expect(queue.getSnapshot()[0]?.progress).toBe(0.5);
    expect(listener).toHaveBeenCalled();
    await flush();
  });
});
