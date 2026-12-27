"use client";

import type { DocumentDto } from "@pdf-chat/shared";
import { CheckCircle2, FileUp, RotateCcw, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";
import { formatBytes } from "./format";
import { UploadQueue, type UploadItem } from "./upload-queue";
import { uploadDocument } from "./upload-request";

const EMPTY: readonly UploadItem[] = [];

function useUploadQueue(onUploaded: (document: DocumentDto) => void, onCancelled: () => void) {
  const [queue] = useState(() => new UploadQueue({ upload: uploadDocument, concurrency: 3 }));
  useEffect(() => queue.setUploadedHandler(onUploaded), [queue, onUploaded]);
  useEffect(() => queue.setCancelledHandler(onCancelled), [queue, onCancelled]);
  const items = useSyncExternalStore(queue.subscribe, queue.getSnapshot, () => EMPTY);

  // Leaving the page cancels uploads still running, and the browser asks
  // first if the tab is about to close on one.
  const busy = items.some((item) => item.status === "uploading" || item.status === "queued");
  useEffect(() => {
    if (!busy) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);
  useEffect(() => () => queue.cancelAll(), [queue]);

  return { queue, items };
}

function statusText(item: UploadItem): string {
  switch (item.status) {
    case "queued":
      return "Waiting…";
    case "uploading":
      return `Uploading… ${Math.round(item.progress * 100)}%`;
    case "done":
      return "Uploaded";
    case "cancelled":
      return "Cancelled";
    case "failed":
      return item.error ?? "Failed";
  }
}

function UploadRow({ item, queue }: { item: UploadItem; queue: UploadQueue }) {
  const active = item.status === "queued" || item.status === "uploading";
  return (
    <li className="flex flex-col gap-2 py-3" aria-label={item.name}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium" title={item.name}>
            {item.name}
          </p>
          <p
            className={cn(
              "text-xs",
              item.status === "failed" ? "text-destructive" : "text-muted-foreground",
            )}
            role={item.status === "failed" ? "alert" : undefined}
          >
            {formatBytes(item.size)} · {statusText(item)}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {item.status === "done" && item.document && (
            <Button asChild variant="ghost" size="sm">
              <Link href={`/documents/${item.document.id}`}>
                <CheckCircle2 className="text-success" aria-hidden />
                View
              </Link>
            </Button>
          )}
          {active && (
            <Button variant="ghost" size="sm" onClick={() => queue.cancel(item.id)}>
              Cancel
            </Button>
          )}
          {!active && item.status !== "done" && item.retryable && (
            <Button variant="ghost" size="sm" onClick={() => queue.retry(item.id)}>
              <RotateCcw aria-hidden />
              Retry
            </Button>
          )}
          {!active && (
            <Button
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label={`Dismiss ${item.name}`}
              onClick={() => queue.dismiss(item.id)}
            >
              <X aria-hidden />
            </Button>
          )}
        </div>
      </div>
      {item.status === "uploading" && (
        <Progress value={item.progress} label={`Uploading ${item.name}`} />
      )}
    </li>
  );
}

/** Drag and drop or pick PDFs; each uploads as its own request, three at a time. */
export function UploadPanel({
  maxUploadBytes,
  onChange,
}: {
  /** Unknown until the first list loads; the API checks regardless. */
  maxUploadBytes: number | undefined;
  /** The user's documents may have changed: refresh what shows them. */
  onChange: () => void;
}) {
  const { queue, items } = useUploadQueue((document) => {
    toast.success(`Uploaded “${document.filename}”`);
    onChange();
  }, onChange);
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  // A PDF dropped beside the drop zone would otherwise open in the tab and
  // end the page, uploads and all.
  useEffect(() => {
    const block = (event: DragEvent) => event.preventDefault();
    window.addEventListener("dragover", block);
    window.addEventListener("drop", block);
    return () => {
      window.removeEventListener("dragover", block);
      window.removeEventListener("drop", block);
    };
  }, []);

  const finished = items.some((i) => i.status !== "queued" && i.status !== "uploading");

  return (
    <section aria-labelledby={`${inputId}-heading`} className="flex flex-col gap-4">
      <h2 id={`${inputId}-heading`} className="sr-only">
        Upload PDFs
      </h2>
      <div
        onDragEnter={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragOver={(event) => event.preventDefault()}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          queue.add(event.dataTransfer.files, maxUploadBytes);
        }}
        data-testid="dropzone"
        className={cn(
          "flex flex-col items-center gap-3 rounded-lg border-2 border-dashed px-6 py-10 text-center transition-colors",
          dragging ? "border-primary bg-accent/50" : "border-border",
        )}
      >
        <FileUp className="text-muted-foreground size-8" aria-hidden />
        <div>
          <p className="font-medium">Drag PDFs here</p>
          <p className="text-muted-foreground text-sm">
            {maxUploadBytes ? `Up to ${formatBytes(maxUploadBytes)} each` : "PDF files only"}
          </p>
        </div>
        <Button type="button" variant="outline" onClick={() => input.current?.click()}>
          Choose files
        </Button>
        <input
          ref={input}
          id={inputId}
          type="file"
          accept="application/pdf,.pdf"
          multiple
          className="sr-only"
          aria-label="Choose PDF files to upload"
          tabIndex={-1}
          onChange={(event) => {
            if (event.target.files) queue.add(event.target.files, maxUploadBytes);
            event.target.value = "";
          }}
        />
      </div>

      {items.length > 0 && (
        <div className="rounded-lg border px-4">
          <div className="flex items-center justify-between border-b py-2">
            <h3 className="text-sm font-medium">Uploads</h3>
            {finished && (
              <Button variant="ghost" size="sm" onClick={() => queue.clearFinished()}>
                Clear finished
              </Button>
            )}
          </div>
          <ul className="divide-y" aria-label="Uploads">
            {items.map((item) => (
              <UploadRow key={item.id} item={item} queue={queue} />
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
