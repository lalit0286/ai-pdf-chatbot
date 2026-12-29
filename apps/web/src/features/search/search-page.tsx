"use client";

import {
  SEARCH_QUESTION_MAX_LENGTH,
  splitCitations,
  type AnswerDoneEvent,
  type SearchPassage,
  type SearchResponse,
} from "@pdf-chat/shared";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, FileText, LoaderCircle, Search, SearchX, Square, X } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { documentKey, getDocument } from "@/features/documents/documents-api";
import { cn } from "@/lib/utils";
import { streamAnswer } from "./answer-api";
import { describeNotSearched, formatScore, passageHref } from "./search-api";

interface Asking {
  phase: "asking";
  question: string;
  /** The passages given to the model; null until they arrive. */
  sources: SearchResponse | null;
  /** The model is reasoning before it writes. */
  thinking: boolean;
  text: string;
  done: AnswerDoneEvent | null;
  /** The model failed after the answer began. */
  failure: string | null;
  stopped: boolean;
}

type AskState = { phase: "idle" } | Asking | { phase: "error"; question: string; message: string };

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

const isStreaming = (state: AskState) =>
  state.phase === "asking" && !state.done && !state.failure && !state.stopped;

export function SearchPage() {
  const scope = useDocumentScope();
  const [question, setQuestion] = useState("");
  const [state, setState] = useState<AskState>({ phase: "idle" });
  const inFlight = useRef<AbortController | null>(null);

  // Leaving the page stops an answer still being written.
  useEffect(() => () => inFlight.current?.abort(), []);

  function update(controller: AbortController, change: (current: Asking) => Asking) {
    if (inFlight.current !== controller) return;
    setState((current) => (current.phase === "asking" ? change(current) : current));
  }

  async function ask(event?: FormEvent) {
    event?.preventDefault();
    const asked = question.trim();
    if (!asked) return;
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    setState({
      phase: "asking",
      question: asked,
      sources: null,
      thinking: false,
      text: "",
      done: null,
      failure: null,
      stopped: false,
    });
    try {
      await streamAnswer(
        { question: asked, ...(scope.id && { documentIds: [scope.id] }) },
        {
          onSources: (sources) => update(controller, (s) => ({ ...s, sources })),
          onThinking: () => update(controller, (s) => ({ ...s, thinking: true })),
          onDelta: (text) => update(controller, (s) => ({ ...s, text: s.text + text })),
          onDone: (done) => update(controller, (s) => ({ ...s, done })),
          onError: (error) => update(controller, (s) => ({ ...s, failure: error.message })),
        },
        controller.signal,
      );
    } catch (error) {
      if (controller.signal.aborted || inFlight.current !== controller) return;
      setState({
        phase: "error",
        question: asked,
        message: error instanceof Error ? error.message : "The question couldn't be answered.",
      });
    }
  }

  function stop() {
    const controller = inFlight.current;
    if (!controller) return;
    update(controller, (s) => ({ ...s, stopped: true }));
    controller.abort();
  }

  const streaming = isStreaming(state);
  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Search</h1>
        <p className="text-muted-foreground text-sm">
          Ask a question about your documents. The answer is written on this computer from the
          passages that match best, and cites them.
        </p>
      </div>

      <form onSubmit={(event) => void ask(event)} className="flex flex-col gap-3" role="search">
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
          {streaming ? (
            <Button type="button" variant="outline" onClick={stop}>
              <Square aria-hidden />
              Stop
            </Button>
          ) : (
            <Button type="submit" disabled={!question.trim()}>
              <Search aria-hidden />
              Ask
            </Button>
          )}
        </div>
      </form>

      <section aria-label="Results" aria-busy={streaming} className="flex flex-col gap-6">
        <Results state={state} onRetry={() => void ask()} />
      </section>
    </div>
  );
}

function Results({ state, onRetry }: { state: AskState; onRetry: () => void }) {
  if (state.phase === "idle") return null;

  if (state.phase === "error") {
    return (
      <div role="alert" className="flex flex-col items-start gap-3 rounded-lg border p-6">
        <p className="font-medium">The question couldn&apos;t be answered.</p>
        <p className="text-muted-foreground text-sm" data-testid="search-error">
          {state.message}
        </p>
        <Button variant="outline" size="sm" onClick={onRetry}>
          Try again
        </Button>
      </div>
    );
  }

  const { sources } = state;
  if (!sources) {
    return (
      <p className="text-muted-foreground flex items-center gap-2 text-sm">
        <LoaderCircle className="size-4 animate-spin" aria-hidden />
        Finding the passages that match…
      </p>
    );
  }

  const notSearched =
    sources.notSearched.length > 0 ? (
      <p className="text-muted-foreground text-sm" data-testid="not-searched">
        Not searched: {describeNotSearched(sources.notSearched)}.
      </p>
    ) : null;

  if (sources.status === "no_documents") {
    return (
      <div className="flex flex-col items-center gap-3 rounded-lg border p-10 text-center">
        <FileText className="text-muted-foreground size-8" aria-hidden />
        <p className="font-medium">
          {sources.notSearched.length > 0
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

  if (sources.status === "no_relevant_matches") {
    return (
      <div className="flex flex-col gap-4">
        <div
          className="flex flex-col items-center gap-2 rounded-lg border p-10 text-center"
          data-testid="no-matches"
        >
          <SearchX className="text-muted-foreground size-8" aria-hidden />
          <p className="font-medium">Nothing in your documents closely matches this question</p>
          <p className="text-muted-foreground max-w-prose text-sm">
            So no answer was written: it could only have come from the model&apos;s own memory. Try
            other words, or ask about something specific in a document. Questions about a whole
            document, such as &ldquo;what is this about?&rdquo;, don&apos;t work yet.
          </p>
          {sources.bestScore !== null && sources.minScore !== null && (
            <p className="text-muted-foreground text-xs">
              The closest passage scored {formatScore(sources.bestScore)}; passages need at least{" "}
              {formatScore(sources.minScore)}.
            </p>
          )}
        </div>
        {notSearched}
      </div>
    );
  }

  const cited = new Set(state.done?.citations ?? []);
  return (
    <>
      <Answer state={state} passages={sources.passages} />
      <div className="flex flex-col gap-3">
        <h2 className="text-sm font-medium">Sources</h2>
        <ol className="flex flex-col gap-3" aria-label="Sources">
          {sources.passages.map((passage, i) => (
            <Source
              key={passage.chunkIds.join(",")}
              n={i + 1}
              passage={passage}
              cited={cited.has(i + 1)}
            />
          ))}
        </ol>
        {notSearched}
      </div>
    </>
  );
}

function Answer({ state, passages }: { state: Asking; passages: readonly SearchPassage[] }) {
  const { done, failure, stopped, text, thinking } = state;
  const writing = !done && !failure && !stopped;
  return (
    <div className="flex flex-col gap-3 rounded-lg border p-5" data-testid="answer">
      <h2 className="text-sm font-medium">Answer</h2>
      {text === "" && writing ? (
        <p className="text-muted-foreground flex items-center gap-2 text-sm">
          <LoaderCircle className="size-4 animate-spin" aria-hidden />
          {thinking
            ? "Reading the passages and thinking it over…"
            : "Writing… The first answer in a while can take longer while the model loads."}
        </p>
      ) : (
        <p
          className={cn(
            "leading-relaxed whitespace-pre-line",
            done?.outcome === "not_found" && "text-muted-foreground",
          )}
          data-testid="answer-text"
          aria-live="polite"
        >
          {splitCitations(text, passages.length).map((part, i) =>
            part.type === "text" ? (
              <span key={i}>{part.text}</span>
            ) : (
              <span key={i}>
                {part.numbers.map((n) => (
                  <a
                    key={n}
                    href={`#source-${n}`}
                    className="text-primary mx-0.5 align-super text-xs font-medium underline-offset-2 hover:underline"
                    aria-label={`Source ${n}`}
                  >
                    [{n}]
                  </a>
                ))}
              </span>
            ),
          )}
          {writing && (
            <span
              className="bg-foreground ml-0.5 inline-block h-4 w-1.5 animate-pulse align-middle"
              aria-hidden
            />
          )}
        </p>
      )}
      <AnswerNotes state={state} />
    </div>
  );
}

/** What the user should know about how the answer ended. */
function AnswerNotes({ state }: { state: Asking }) {
  const { done, failure, stopped } = state;
  const notes: string[] = [];
  if (failure) notes.push(`${failure}${state.text ? " The answer above is incomplete." : ""}`);
  if (stopped) notes.push("Stopped. The answer above is incomplete.");
  if (done?.outcome === "not_found") notes.push("The passages below don't answer this question.");
  if (done?.outcome === "cut_off")
    notes.push(
      state.text
        ? "The answer reached the length limit and stops here."
        : "The model used its whole length limit thinking and wrote no answer. Try a narrower question.",
    );
  if (done?.outcome === "answered" && done.citations.length === 0) {
    notes.push("This answer cites no source: check it against the passages below.");
  }
  if (done && done.invalidCitations.length > 0) {
    notes.push(
      `It also cited ${done.invalidCitations.map((n) => `[${n}]`).join(", ")}, which match no source.`,
    );
  }
  return (
    <>
      {notes.map((note) => (
        <p
          key={note}
          role={failure ? "alert" : undefined}
          className="text-muted-foreground flex items-start gap-2 text-sm"
          data-testid="answer-note"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          {note}
        </p>
      ))}
      {done && (
        <p className="text-muted-foreground text-xs" data-testid="answer-meta">
          {done.model} on this computer
          {done.timings.firstTokenMs !== null &&
            ` · first words after ${(done.timings.firstTokenMs / 1000).toFixed(1)} s`}{" "}
          · {(done.timings.totalMs / 1000).toFixed(1)} s in all
        </p>
      )}
    </>
  );
}

function Source({ n, passage, cited }: { n: number; passage: SearchPassage; cited: boolean }) {
  return (
    <li
      id={`source-${n}`}
      className={cn(
        "flex scroll-mt-20 flex-col gap-2 rounded-lg border p-4 target:ring-2",
        cited && "border-primary/40",
      )}
      data-testid="passage"
    >
      <div className="flex items-start justify-between gap-4 text-sm">
        <Link
          href={passageHref(passage)}
          className="font-medium break-words underline-offset-4 hover:underline"
        >
          [{n}] {passage.filename} · page {passage.pageNumber}
        </Link>
        <span
          className="text-muted-foreground shrink-0 tabular-nums"
          title="Cosine similarity to your question: higher is closer. Compare passages of one search, not across searches."
        >
          {cited ? "cited · " : ""}score {formatScore(passage.score)}
        </span>
      </div>
      <p className="text-sm leading-relaxed whitespace-pre-line">{passage.text}</p>
    </li>
  );
}
