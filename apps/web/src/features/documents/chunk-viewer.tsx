"use client";

import type { ChunkDto, ChunkingSettingsDto } from "@pdf-chat/shared";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { CHUNK_PAGE_SIZE, documentChunksKey, listChunks } from "./documents-api";

const UNIT_NAMES: Record<string, string> = {
  characters: "characters",
  "estimated-tokens": "estimated tokens",
};
const unitName = (unit: string) => UNIT_NAMES[unit] ?? unit;

/**
 * One chunk. The overlap, the start that repeats the end of the previous
 * chunk, is shaded and underlined. Not marker yellow: that is kept for cited
 * passages.
 */
function ChunkCard({ chunk, unit }: { chunk: ChunkDto; unit: string }) {
  // `overlap` counts UTF-16 units, so plain slice() matches it exactly and
  // never splits a character (the server cuts only between characters).
  const repeated = chunk.text.slice(0, chunk.overlap);
  const fresh = chunk.text.slice(chunk.overlap);
  return (
    <li
      className="flex flex-col gap-2 rounded-lg border p-4"
      aria-label={`Chunk ${chunk.index + 1}`}
    >
      <p className="text-muted-foreground flex flex-wrap gap-x-3 gap-y-1 text-xs">
        <span className="text-foreground font-medium">#{chunk.index + 1}</span>
        <span>Page {chunk.pageNumber}</span>
        <span>
          {chunk.length.toLocaleString()} {unitName(unit)}
        </span>
        {chunk.overlap > 0 && (
          <span data-testid="chunk-overlap">
            {[...repeated].length.toLocaleString()} characters overlap
          </span>
        )}
      </p>
      <p className="text-sm leading-relaxed whitespace-pre-wrap">
        {repeated && (
          <span
            className="bg-muted decoration-muted-foreground/60 rounded-sm underline decoration-dashed underline-offset-4"
            title="Repeated from the end of the previous chunk"
            data-testid="overlap-text"
          >
            {repeated}
          </span>
        )}
        {fresh}
      </p>
    </li>
  );
}

function SettingsLine({
  settings,
  total,
}: {
  settings: ChunkingSettingsDto | null;
  total: number;
}) {
  return (
    <p className="text-muted-foreground text-sm">
      {total.toLocaleString()} {total === 1 ? "chunk" : "chunks"}
      {settings &&
        ` · up to ${settings.size.toLocaleString()} ${unitName(settings.lengthUnit)}, ` +
          `${settings.overlap.toLocaleString()} overlap · chunker v${settings.version}`}
    </p>
  );
}

/**
 * The chunks made from the document's text, as later phases will embed and
 * search them: to inspect what extraction and chunking produced.
 */
export function ChunkViewer({ documentId }: { documentId: string }) {
  const [page, setPage] = useState(1);
  const chunks = useQuery({
    queryKey: documentChunksKey(documentId, page),
    queryFn: ({ signal }) => listChunks(documentId, page, signal),
    placeholderData: keepPreviousData,
  });
  const data = chunks.data;

  return (
    <section aria-labelledby="chunks-heading" className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 id="chunks-heading" className="text-lg font-semibold">
          Extracted chunks
        </h2>
        {data ? (
          <SettingsLine settings={data.chunkingSettings} total={data.total} />
        ) : (
          <Skeleton className="h-4 w-64" />
        )}
        <p className="text-muted-foreground text-xs">
          <span className="bg-muted rounded-sm px-1 underline decoration-dashed underline-offset-4">
            Shaded text
          </span>{" "}
          repeats the end of the previous chunk (the overlap). Chunks never cross pages.
        </p>
      </div>

      {chunks.isError && !data ? (
        <div role="alert" className="flex flex-col items-start gap-3 rounded-lg border p-6">
          <p className="font-medium">The chunks could not be loaded.</p>
          <p className="text-muted-foreground text-sm">{chunks.error.message}</p>
          <Button variant="outline" size="sm" onClick={() => void chunks.refetch()}>
            Try again
          </Button>
        </div>
      ) : !data ? (
        <div className="flex flex-col gap-3" aria-busy="true" aria-label="Loading chunks">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : data.total === 0 ? (
        <p className="text-muted-foreground rounded-lg border p-6 text-sm">No chunks yet.</p>
      ) : (
        <>
          <ol
            className={`flex flex-col gap-3 transition-opacity ${chunks.isPlaceholderData ? "opacity-60" : ""}`}
            aria-label="Chunks"
            aria-busy={chunks.isFetching}
          >
            {data.items.map((chunk) => (
              <ChunkCard
                key={chunk.id}
                chunk={chunk}
                unit={data.chunkingSettings?.lengthUnit ?? "characters"}
              />
            ))}
          </ol>
          {data.totalPages > 1 && (
            <nav aria-label="Chunk pages" className="flex items-center justify-between gap-4">
              <p className="text-muted-foreground text-sm">
                Chunks {(data.page - 1) * CHUNK_PAGE_SIZE + 1}–
                {Math.min(data.page * CHUNK_PAGE_SIZE, data.total)} of {data.total}
              </p>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={data.page <= 1}
                  onClick={() => setPage(data.page - 1)}
                >
                  <ChevronLeft aria-hidden />
                  Previous
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={data.page >= data.totalPages}
                  onClick={() => setPage(data.page + 1)}
                >
                  Next
                  <ChevronRight aria-hidden />
                </Button>
              </div>
            </nav>
          )}
        </>
      )}
    </section>
  );
}
