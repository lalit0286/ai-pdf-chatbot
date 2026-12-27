"use client";

import {
  DOCUMENT_STATUSES,
  type DocumentDto,
  type DocumentListResponse,
  type DocumentStatus,
} from "@pdf-chat/shared";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, FileText, Search } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { documentListKey, documentsKey, listDocuments, pollWhileInProgress } from "./documents-api";
import { formatBytes, formatDate, statusLabel } from "./format";
import { RetryButton } from "./retry-button";
import { StatusBadge } from "./status-badge";
import { UploadPanel } from "./upload-panel";
import { useDocumentFilters } from "./use-document-filters";

const PAGE_SIZE = 10;

/**
 * Statuses offered in the filter: those a document can have now. READY
 * ("Ready") comes with search in Phase 7; until then it would find nothing.
 */
const FILTER_STATUSES: readonly DocumentStatus[] = DOCUMENT_STATUSES.filter(
  (status) => status !== "READY",
);

function StorageMeter({ storage }: { storage: DocumentListResponse["storage"] | undefined }) {
  if (!storage) return <Skeleton className="h-4 w-40" />;
  return (
    <p className="text-muted-foreground text-sm">
      {formatBytes(storage.usedBytes)} of {formatBytes(storage.quotaBytes)} used
    </p>
  );
}

function SearchBox({ value, onChange }: { value: string; onChange: (q: string) => void }) {
  const [text, setText] = useState(value);
  // Follow the URL when it changes from outside (back button, cleared filters).
  const [synced, setSynced] = useState(value);
  if (value !== synced) {
    setSynced(value);
    if (text.trim() !== value) setText(value);
  }
  useEffect(() => {
    const trimmed = text.trim();
    if (trimmed === value) return;
    const timer = setTimeout(() => onChange(trimmed), 300);
    return () => clearTimeout(timer);
  }, [text, value, onChange]);

  return (
    <div className="relative flex-1">
      <Search
        className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2"
        aria-hidden
      />
      <Input
        type="search"
        placeholder="Search by filename"
        aria-label="Search documents by filename"
        className="pl-9"
        maxLength={200}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
    </div>
  );
}

function ListSkeleton() {
  return (
    <ul className="divide-y rounded-lg border" aria-busy="true" aria-label="Loading documents">
      {Array.from({ length: 5 }, (_, i) => (
        <li key={i} className="flex items-center gap-4 px-4 py-3">
          <Skeleton className="size-5" />
          <Skeleton className="h-4 flex-1" />
          <Skeleton className="hidden h-4 w-16 sm:block" />
          <Skeleton className="hidden h-4 w-24 sm:block" />
        </li>
      ))}
    </ul>
  );
}

function DocumentRow({ document }: { document: DocumentDto }) {
  return (
    <li>
      <Link
        href={`/documents/${document.id}`}
        className="hover:bg-accent/50 focus-visible:bg-accent/50 grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-1 px-4 py-3 outline-none sm:grid-cols-[auto_1fr_7rem_5rem_7rem]"
      >
        <FileText className="text-muted-foreground size-5" aria-hidden />
        <span className="truncate font-medium" title={document.filename}>
          {document.filename}
        </span>
        <span className="sm:order-none">
          <StatusBadge status={document.status} />
        </span>
        <span className="text-muted-foreground col-start-2 text-xs sm:col-start-auto sm:text-right sm:text-sm">
          {formatBytes(document.fileSize)}
          <span className="sm:hidden"> · {formatDate(document.createdAt)}</span>
        </span>
        <span className="text-muted-foreground hidden text-right text-sm sm:block">
          {formatDate(document.createdAt)}
        </span>
      </Link>
      {document.status === "FAILED" && (
        <div className="flex items-center justify-between gap-3 px-4 pb-3 pl-12">
          <p className="text-destructive text-sm" data-testid="processing-error">
            {document.processingError ?? "Processing failed."}
          </p>
          <RetryButton document={document} />
        </div>
      )}
    </li>
  );
}

export function DocumentsPage() {
  const { filters, setFilters } = useDocumentFilters();
  const queryClient = useQueryClient();
  const params = {
    page: filters.page,
    pageSize: PAGE_SIZE,
    ...(filters.q && { q: filters.q }),
    ...(filters.status && { status: filters.status }),
  };
  const list = useQuery({
    queryKey: documentListKey(params),
    queryFn: ({ signal }) => listDocuments(params, signal),
    placeholderData: keepPreviousData,
    // Watch statuses change while something on this page is queued or processing.
    refetchInterval: (query) => pollWhileInProgress(query.state.data?.items),
  });
  const filtered = Boolean(filters.q || filters.status);
  const data = list.data;

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Documents</h1>
        <StorageMeter storage={data?.storage} />
      </div>

      <UploadPanel
        maxUploadBytes={data?.storage.maxUploadBytes}
        onChange={() => void queryClient.invalidateQueries({ queryKey: documentsKey })}
      />

      <section aria-label="Your documents" className="flex flex-col gap-4">
        <div className="flex flex-col gap-2 sm:flex-row">
          <SearchBox value={filters.q} onChange={(q) => setFilters({ q, page: 1 })} />
          <select
            aria-label="Filter by status"
            className="border-input bg-background h-9 rounded-md border px-3 text-sm"
            value={filters.status ?? ""}
            onChange={(event) =>
              setFilters({
                status: FILTER_STATUSES.find((s) => s === event.target.value),
                page: 1,
              })
            }
          >
            <option value="">All statuses</option>
            {FILTER_STATUSES.map((status) => (
              <option key={status} value={status}>
                {statusLabel(status)}
              </option>
            ))}
          </select>
        </div>

        {list.isPending ? (
          <ListSkeleton />
        ) : list.isError && !data ? (
          <div role="alert" className="flex flex-col items-start gap-3 rounded-lg border p-6">
            <p className="font-medium">Your documents could not be loaded.</p>
            <p className="text-muted-foreground text-sm">{list.error.message}</p>
            <Button variant="outline" size="sm" onClick={() => void list.refetch()}>
              Try again
            </Button>
          </div>
        ) : data && data.total === 0 && !filtered ? (
          <div className="flex flex-col items-center gap-2 rounded-lg border p-10 text-center">
            <FileText className="text-muted-foreground size-8" aria-hidden />
            <p className="font-medium">No documents yet</p>
            <p className="text-muted-foreground text-sm">Upload a PDF above to get started.</p>
          </div>
        ) : data && data.items.length === 0 ? (
          <div className="flex flex-col items-center gap-3 rounded-lg border p-10 text-center">
            <p className="font-medium">No documents match</p>
            <p className="text-muted-foreground text-sm">
              {filtered ? "Try another search or status." : "This page is empty."}
            </p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setFilters({ q: undefined, status: undefined, page: 1 })}
            >
              {filtered ? "Clear filters" : "Back to the first page"}
            </Button>
          </div>
        ) : data ? (
          <>
            <ul
              className={`divide-y rounded-lg border transition-opacity ${list.isPlaceholderData ? "opacity-60" : ""}`}
              aria-label="Documents"
              aria-busy={list.isFetching}
            >
              {data.items.map((document) => (
                <DocumentRow key={document.id} document={document} />
              ))}
            </ul>
            <nav aria-label="Pagination" className="flex items-center justify-between gap-4">
              <p className="text-muted-foreground text-sm">
                {data.total} {data.total === 1 ? "document" : "documents"} · Page {data.page} of{" "}
                {Math.max(1, data.totalPages)}
              </p>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={data.page <= 1}
                  onClick={() => setFilters({ page: data.page - 1 })}
                >
                  <ChevronLeft aria-hidden />
                  Previous
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={data.page >= data.totalPages}
                  onClick={() => setFilters({ page: data.page + 1 })}
                >
                  Next
                  <ChevronRight aria-hidden />
                </Button>
              </div>
            </nav>
          </>
        ) : null}
      </section>
    </div>
  );
}
