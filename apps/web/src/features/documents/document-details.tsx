"use client";

import type { DocumentDto, DocumentStatus } from "@pdf-chat/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, ArrowLeft, Download, LoaderCircle, Search, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogDestructive,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError } from "@/lib/api-client";
import {
  deleteDocument,
  documentFileKey,
  documentKey,
  documentsKey,
  getDocument,
  getDocumentFile,
  isInProgress,
  pollWhileInProgress,
} from "./documents-api";
import { ChunkViewer } from "./chunk-viewer";
import { formatBytes, formatDateTime } from "./format";
import { RetryButton } from "./retry-button";
import { StatusBadge } from "./status-badge";

/** Offers the bytes as a download under the document's name. */
function saveFile(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  // Long enough for the download to start; then the bytes can be freed.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Shows a PDF blob in a frame, through a blob: URL revoked when it changes or
 * leaves. `page` opens it at that page (#page=N, which browsers' PDF viewers
 * follow), as a search result's link asks.
 */
function PdfFrame({ blob, title, page }: { blob: Blob; title: string; page?: number }) {
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    const url = URL.createObjectURL(blob);
    if (frame.current) frame.current.src = page ? `${url}#page=${page}` : url;
    return () => URL.revokeObjectURL(url);
  }, [blob, page]);
  return <iframe ref={frame} title={title} className="h-full w-full" />;
}

/**
 * The PDF is fetched with the Bearer header and shown from a blob: URL, so
 * the access token never appears in a URL. The blob is typed as a PDF, so the
 * frame can only show it in the browser's PDF viewer.
 */
function Preview({
  document: doc,
  file,
  page,
}: {
  document: DocumentDto;
  file: ReturnType<typeof useFile>;
  page?: number;
}) {
  if (file.isError) {
    return (
      <div
        role="alert"
        className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
      >
        <p className="font-medium">The preview could not be loaded.</p>
        <p className="text-muted-foreground text-sm">{file.error.message}</p>
        <Button variant="outline" size="sm" onClick={() => void file.refetch()}>
          Try again
        </Button>
      </div>
    );
  }
  if (!file.data)
    return <Skeleton className="h-full w-full rounded-none" aria-label="Loading preview" />;
  return <PdfFrame blob={file.data} title={`Preview of ${doc.filename}`} page={page} />;
}

function useFile(id: string, enabled: boolean) {
  return useQuery({
    queryKey: documentFileKey(id),
    queryFn: ({ signal }) => getDocumentFile(id, signal),
    enabled,
    // The bytes behind an ID never change; keep them while the page is open.
    staleTime: Infinity,
    gcTime: 60_000,
  });
}

/** What the status means for the user, and what they can do about it. */
function ProcessingNotice({ document: doc }: { document: DocumentDto }) {
  if (doc.status === "FAILED") {
    return (
      <div
        role="alert"
        className="border-destructive/40 bg-destructive/5 flex flex-col gap-3 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between"
      >
        <div className="flex gap-3">
          <AlertCircle className="text-destructive mt-0.5 size-5 shrink-0" aria-hidden />
          <div>
            <p className="font-medium">Processing failed</p>
            <p className="text-muted-foreground text-sm" data-testid="processing-error">
              {doc.processingError ?? "Something went wrong while reading this PDF."}
            </p>
          </div>
        </div>
        <RetryButton document={doc} size="default" />
      </div>
    );
  }
  if (isInProgress(doc.status)) {
    return (
      <div
        role="status"
        className="text-muted-foreground flex items-center gap-2 rounded-lg border p-4 text-sm"
      >
        <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden />
        {IN_PROGRESS_MESSAGES[doc.status] ?? "Processing. This page updates by itself."}
      </div>
    );
  }
  if (doc.needsReindex) {
    return (
      <p className="text-destructive rounded-lg border p-4 text-sm" data-testid="reindex-notice">
        This document was indexed with a different embedding model than the one configured now, so
        it won&apos;t be searched until it is reindexed. An administrator can run{" "}
        <code>pnpm vectors:reindex</code>.
      </p>
    );
  }
  if (doc.status === "READY") {
    return (
      <div className="text-muted-foreground flex flex-col gap-3 rounded-lg border p-4 text-sm sm:flex-row sm:items-center sm:justify-between">
        <p>
          Every passage has been embedded and stored for search
          {doc.embeddedAt ? ` (${formatDateTime(doc.embeddedAt)})` : ""}.
        </p>
        <Button asChild variant="outline" size="sm" className="shrink-0">
          <Link href={`/search?document=${encodeURIComponent(doc.id)}`}>
            <Search aria-hidden />
            Search this document
          </Link>
        </Button>
      </div>
    );
  }
  return null;
}

const IN_PROGRESS_MESSAGES: Partial<Record<DocumentStatus, string>> = {
  PENDING: "Waiting to be processed. This page updates by itself.",
  PROCESSING: "Extracting text and splitting it into chunks. This page updates by itself.",
  EXTRACTED:
    "The text is split into chunks, waiting to be embedded. If it stays here, no embedding provider may be configured. This page updates by itself.",
  EMBEDDING:
    "Embedding the chunks and storing them for search. Large documents, or a provider's rate limit, can make this take a while. This page updates by itself.",
};

function DeleteButton({ document: doc }: { document: DocumentDto }) {
  const [open, setOpen] = useState(false);
  const router = useRouter();
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: () => deleteDocument(doc.id),
    onSuccess: () => {
      setOpen(false);
      toast.success(`Deleted “${doc.filename}”`);
      queryClient.removeQueries({ queryKey: documentKey(doc.id) });
      queryClient.removeQueries({ queryKey: documentFileKey(doc.id) });
      void queryClient.invalidateQueries({ queryKey: documentsKey });
      router.replace("/documents");
    },
    onError: (error) => {
      toast.error(
        error instanceof ApiError && error.status === 404
          ? "That document was already deleted."
          : `Could not delete “${doc.filename}”. ${error.message}`,
      );
    },
  });

  return (
    <AlertDialog open={open} onOpenChange={(next) => !remove.isPending && setOpen(next)}>
      <AlertDialogTrigger asChild>
        <Button variant="outline" className="text-destructive hover:text-destructive">
          <Trash2 aria-hidden />
          Delete
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogTitle>Delete this document?</AlertDialogTitle>
        <AlertDialogDescription>
          “{doc.filename}” will be deleted permanently. This cannot be undone.
        </AlertDialogDescription>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={remove.isPending}>Cancel</AlertDialogCancel>
          <AlertDialogDestructive disabled={remove.isPending} onClick={() => remove.mutate()}>
            {remove.isPending ? "Deleting…" : "Delete"}
          </AlertDialogDestructive>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** `page`: open the preview at this page (from a search result's link). */
export function DocumentDetails({ id, page }: { id: string; page?: number }) {
  const query = useQuery({
    queryKey: documentKey(id),
    queryFn: ({ signal }) => getDocument(id, signal),
    retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 1,
    // Follow the status while the document is queued or processing, then stop.
    refetchInterval: (query) => {
      const current = query.state.data?.document;
      return pollWhileInProgress(current ? [current] : undefined);
    },
  });
  const doc = query.data?.document;
  const file = useFile(id, Boolean(doc));

  if (query.isError) {
    const missing = query.error instanceof ApiError && query.error.status === 404;
    return (
      <div role="alert" className="flex flex-col items-start gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">
          {missing ? "Document not found" : "This document could not be loaded"}
        </h1>
        <p className="text-muted-foreground">
          {missing ? "It may have been deleted." : query.error.message}
        </p>
        <Button asChild variant="outline">
          <Link href="/documents">Back to documents</Link>
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <Link
        href="/documents"
        className="text-muted-foreground hover:text-foreground inline-flex w-fit items-center gap-1 text-sm"
      >
        <ArrowLeft className="size-4" aria-hidden />
        Documents
      </Link>

      {doc ? (
        <>
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
            <h1 className="text-2xl font-semibold tracking-tight break-words">{doc.filename}</h1>
            <div className="flex shrink-0 gap-2">
              <Button
                variant="outline"
                disabled={!file.data}
                onClick={() => file.data && saveFile(file.data, doc.filename)}
              >
                <Download aria-hidden />
                Download
              </Button>
              <DeleteButton document={doc} />
            </div>
          </div>
          <dl className="grid grid-cols-2 gap-4 rounded-lg border p-4 text-sm sm:grid-cols-4">
            <div>
              <dt className="text-muted-foreground">Status</dt>
              <dd className="mt-1">
                <StatusBadge status={doc.status} needsReindex={doc.needsReindex} />
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Size</dt>
              <dd className="mt-1">{formatBytes(doc.fileSize)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Uploaded</dt>
              <dd className="mt-1">{formatDateTime(doc.createdAt)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Pages</dt>
              <dd className="mt-1" data-testid="page-count">
                {doc.pageCount ?? "—"}
              </dd>
            </div>
          </dl>
          <ProcessingNotice document={doc} />
          <div className="h-[60dvh] overflow-hidden rounded-lg border">
            <Preview
              document={doc}
              file={file}
              page={page !== undefined && doc.pageCount && page <= doc.pageCount ? page : undefined}
            />
          </div>
          {["EXTRACTED", "EMBEDDING", "READY"].includes(doc.status) && (
            <ChunkViewer key={doc.updatedAt} documentId={doc.id} />
          )}
        </>
      ) : (
        <div className="flex flex-col gap-4" aria-busy="true" aria-label="Loading document">
          <Skeleton className="h-8 w-2/3" />
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-[60dvh] w-full" />
        </div>
      )}
    </div>
  );
}
