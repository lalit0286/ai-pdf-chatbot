"use client";

import type { SearchResponse } from "@pdf-chat/shared";
import { SEARCH_QUESTION_MAX_LENGTH } from "@pdf-chat/shared";
import { useQuery } from "@tanstack/react-query";
import { FileText, LoaderCircle, Search, SearchX, X } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { documentKey, getDocument } from "@/features/documents/documents-api";
import { describeNotSearched, formatScore, passageHref, searchDocuments } from "./search-api";

type SearchState =
  | { phase: "idle" }
  | { phase: "searching"; question: string }
  | { phase: "done"; question: string; result: SearchResponse }
  | { phase: "error"; question: string; message: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** ?document=<id>: search only that document. */
function useDocumentScope() {
  const raw = useSearchParams().get("document");
  const id = raw && UUID.test(raw) ? raw : undefined;
  const document = useQuery({
    queryKey: documentKey(id ?? ""),
    queryFn: ({ signal }) => getDocument(id ?? "", signal),
    enabled: id !== undefined,
    retry: false,
  });
  return { id, filename: document.data?.document.filename };
}

export function SearchPage() {
  const scope = useDocumentScope();
  const [question, setQuestion] = useState("");
  const [state, setState] = useState<SearchState>({ phase: "idle" });
  const inFlight = useRef<AbortController | null>(null);

  // Leaving the page cancels a search still running.
  useEffect(() => () => inFlight.current?.abort(), []);

  async function run(event?: FormEvent) {
    event?.preventDefault();
    const asked = question.trim();
    if (!asked) return;
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    setState({ phase: "searching", question: asked });
    try {
      const result = await searchDocuments(
        { question: asked, ...(scope.id && { documentIds: [scope.id] }) },
        controller.signal,
      );
      if (!controller.signal.aborted) setState({ phase: "done", question: asked, result });
    } catch (error) {
      if (controller.signal.aborted) return;
      setState({
        phase: "error",
        question: asked,
        message: error instanceof Error ? error.message : "The search failed.",
      });
    }
  }

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Search</h1>
        <p className="text-muted-foreground text-sm">
          Ask a question and see the passages of your documents that match it best. Written answers
          come in a later update.
        </p>
      </div>

      <form onSubmit={(event) => void run(event)} className="flex flex-col gap-3" role="search">
        {scope.id && (
          <div className="flex items-center gap-2 text-sm">
            <span className="text-muted-foreground">Only in</span>
            <span className="bg-accent inline-flex max-w-full items-center gap-1 rounded-md px-2 py-1 font-medium">
              <FileText className="size-4 shrink-0" aria-hidden />
              <span className="truncate" data-testid="search-scope">
                {scope.filename ?? "this document"}
              </span>
              <Link
                href="/search"
                aria-label="Search all documents instead"
                className="text-muted-foreground hover:text-foreground"
              >
                <X className="size-4" aria-hidden />
              </Link>
            </span>
          </div>
        )}
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            aria-label="Question"
            placeholder="For example: how much notice do I need to give?"
            value={question}
            maxLength={SEARCH_QUESTION_MAX_LENGTH}
            onChange={(event) => setQuestion(event.target.value)}
            autoFocus
          />
          <Button type="submit" disabled={!question.trim() || state.phase === "searching"}>
            {state.phase === "searching" ? (
              <LoaderCircle className="animate-spin" aria-hidden />
            ) : (
              <Search aria-hidden />
            )}
            Search
          </Button>
        </div>
      </form>

      <section aria-label="Results" aria-live="polite" aria-busy={state.phase === "searching"}>
        <Results state={state} onRetry={() => void run()} />
      </section>
    </div>
  );
}

function Results({ state, onRetry }: { state: SearchState; onRetry: () => void }) {
  if (state.phase === "idle") return null;

  if (state.phase === "searching") {
    return (
      <p className="text-muted-foreground flex items-center gap-2 text-sm">
        <LoaderCircle className="size-4 animate-spin" aria-hidden />
        Searching… The first search in a while can take a few seconds while the model loads.
      </p>
    );
  }

  if (state.phase === "error") {
    return (
      <div role="alert" className="flex flex-col items-start gap-3 rounded-lg border p-6">
        <p className="font-medium">The search didn&apos;t work.</p>
        <p className="text-muted-foreground text-sm" data-testid="search-error">
          {state.message}
        </p>
        <Button variant="outline" size="sm" onClick={onRetry}>
          Try again
        </Button>
      </div>
    );
  }

  const { result } = state;
  const notSearched =
    result.notSearched.length > 0 ? (
      <p className="text-muted-foreground text-sm" data-testid="not-searched">
        Not searched: {describeNotSearched(result.notSearched)}.
      </p>
    ) : null;

  if (result.status === "no_documents") {
    return (
      <div className="flex flex-col items-center gap-3 rounded-lg border p-10 text-center">
        <FileText className="text-muted-foreground size-8" aria-hidden />
        <p className="font-medium">
          {result.notSearched.length > 0
            ? "None of your documents can be searched yet"
            : "You have no documents to search"}
        </p>
        {notSearched}
        <Button asChild variant="outline" size="sm">
          <Link href="/documents">Go to documents</Link>
        </Button>
      </div>
    );
  }

  if (result.status === "no_relevant_matches") {
    return (
      <div className="flex flex-col gap-4">
        <div
          className="flex flex-col items-center gap-2 rounded-lg border p-10 text-center"
          data-testid="no-matches"
        >
          <SearchX className="text-muted-foreground size-8" aria-hidden />
          <p className="font-medium">Nothing in your documents closely matches this question</p>
          <p className="text-muted-foreground max-w-prose text-sm">
            Try other words, or ask about something specific in a document. Questions about a whole
            document, such as &ldquo;what is this about?&rdquo;, don&apos;t work yet: search finds
            passages, it doesn&apos;t summarise.
          </p>
          {result.bestScore !== null && result.minScore !== null && (
            <p className="text-muted-foreground text-xs">
              The closest passage scored {formatScore(result.bestScore)}; passages need at least{" "}
              {formatScore(result.minScore)}.
            </p>
          )}
        </div>
        {notSearched}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="text-muted-foreground text-sm">
        {result.passages.length} {result.passages.length === 1 ? "passage" : "passages"} from{" "}
        {result.searchedDocuments} {result.searchedDocuments === 1 ? "document" : "documents"}{" "}
        searched · {result.timings.totalMs} ms
      </p>
      <ol className="flex flex-col gap-3" aria-label="Matching passages">
        {result.passages.map((passage) => (
          <li
            key={passage.chunkIds.join(",")}
            className="flex flex-col gap-2 rounded-lg border p-4"
            data-testid="passage"
          >
            <div className="flex items-start justify-between gap-4 text-sm">
              <Link
                href={passageHref(passage)}
                className="font-medium break-words underline-offset-4 hover:underline"
              >
                {passage.filename} · page {passage.pageNumber}
              </Link>
              <span
                className="text-muted-foreground shrink-0 tabular-nums"
                title="Cosine similarity to your question: higher is closer. Compare passages of one search, not across searches."
              >
                score {formatScore(passage.score)}
              </span>
            </div>
            <p className="text-sm leading-relaxed whitespace-pre-line">{passage.text}</p>
          </li>
        ))}
      </ol>
      {notSearched}
    </div>
  );
}
