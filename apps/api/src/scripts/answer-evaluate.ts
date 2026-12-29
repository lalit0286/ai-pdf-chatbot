// Learning tool: measures how well the configured answer model answers from
// retrieved passages. No database or vector store: it chunks the built-in
// calibration documents (the same as `pnpm retrieval:calibrate`), retrieves
// for each question as the app does (top K, minimum score, whole passages
// within the token budget), and asks the model, with the app's own prompt.
//
//   pnpm answer:evaluate [--verbose] [--limit N] [--json FILE]
//
// The README's "Measuring answers" explains how to read the result.
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  buildAnswerMessages,
  characters,
  chunkPages,
  cosineSimilarity,
  DEFAULT_CHUNKING,
  estimateTokens,
  fitToBudget,
  generateAnswer,
  LLMError,
  mergePassages,
  passageTokenBudget,
  type AnswerDone,
  type RetrievedChunk,
} from "@pdf-chat/ai-core";
import { llmEnvSchema, resolveLLMConfig } from "../integrations/llm/config";
import { createLLMProvider } from "../integrations/llm/create-llm-provider";
import { DEFAULT_ESTIMATE_MARGIN } from "../modules/answer/answer.service";
import { resolveRetrievalSettings, retrievalEnvSchema } from "../modules/search/search-config";
import { CALIBRATION_DOCUMENTS, CALIBRATION_QUESTIONS } from "./calibration-set";
import { bold, dim, fail, orFail, providerFromEnv } from "./embedding-tool";

const USAGE = `Usage: pnpm answer:evaluate [--verbose] [--limit N] [--json FILE]

Asks the answer model configured in .env (LLM_*) the built-in calibration
questions, with passages retrieved by the configured embedding model, and
reports how often it answers with the right citation and how often it says
"not in your documents" when the documents do not answer.

  --verbose   print every answer
  --limit N   only the first N questions of each kind
  --json FILE also save every result as JSON`;

type Kind = "answer" | "near_miss" | "summary" | "unrelated";

interface Result {
  question: string;
  kind: Kind;
  /** "document/page" that answers it. */
  expected: string | undefined;
  /** "document/page" of each passage given, in order: passage n is sources[n - 1]. */
  sources: string[];
  /** The expected page was among the passages. */
  retrieved: boolean;
  text: string;
  outcome: AnswerDone["outcome"] | "error";
  citations: number[];
  invalidCitations: number[];
  /** As the verdict below defines it. */
  verdict: "right" | "wrong_citation" | "missed" | "declined" | "answered_anyway" | "error";
  error?: string;
  estimatedPromptTokens: number;
  promptTokens: number | undefined;
  outputTokens: number | undefined;
  firstTokenMs: number | null;
  generationMs: number | null;
}

const LABELS: Record<Kind, string> = {
  answer: "Answerable: should answer, citing the right page",
  near_miss: "Same subject, not answered by the documents: should say not found",
  summary: "About the whole document: should say not found (passages are not the whole)",
  unrelated: "Unrelated to every document: should say not found",
};

const MARKS: Record<Result["verdict"], string> = {
  right: "✓",
  wrong_citation: "≈",
  missed: "✗",
  declined: "✓",
  answered_anyway: "✗",
  error: "!",
};

async function main(): Promise<void> {
  const { values } = (() => {
    try {
      return parseArgs({
        options: {
          verbose: { type: "boolean", default: false },
          limit: { type: "string" },
          json: { type: "string" },
          help: { type: "boolean", default: false },
        },
      });
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error), USAGE);
    }
  })();
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const limit = values.limit === undefined ? Infinity : Number(values.limit);
  if (!(limit >= 1)) fail("--limit must be a positive number", USAGE);

  const nodeEnv = process.env["NODE_ENV"] ?? "development";
  const { provider: embedder, config: embedding } = providerFromEnv({ verbose: values.verbose });
  const llmEnv = (() => {
    try {
      return llmEnvSchema.parse(process.env);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  })();
  const { config: llmConfig, issues } = resolveLLMConfig({ ...llmEnv, NODE_ENV: nodeEnv });
  if (issues.length > 0) fail(issues.map((i) => `${i.path} ${i.message}`).join("\n"));
  if (!llmConfig || llmConfig.provider !== "ollama") {
    fail("Set LLM_PROVIDER=ollama (the default): this tool measures a real model.");
  }
  const llm = createLLMProvider(llmConfig, { nodeEnv });
  const retrieval = resolveRetrievalSettings(retrievalEnvSchema.parse(process.env), embedding);

  // The same chunks the app would make, with offsets so passages merge exactly.
  const chunks: RetrievedChunk[] = CALIBRATION_DOCUMENTS.flatMap((document) =>
    chunkPages(
      document.pages.map((text, i) => ({ pageNumber: i + 1, text })),
      { ...DEFAULT_CHUNKING, length: characters },
    ).map((chunk) => ({
      chunkId: `${document.name}#${chunk.index}`,
      documentId: document.name,
      filename: `${document.name}.pdf`,
      pageNumber: chunk.pageNumber,
      chunkIndex: chunk.index,
      startOffset: chunk.start,
      endOffset: chunk.end,
      content: chunk.text,
      score: 0,
    })),
  );

  process.stdout.write(
    `Questions and passages go to Ollama at ${new URL(llmConfig.baseUrl).host}: they stay on this computer.\n` +
      dim(
        `answers: ${llmConfig.model} · context ${llmConfig.contextLength} · output ≤ ${llmConfig.maxOutputTokens} · think ${String(llmConfig.think ?? "default")}\n` +
          `passages: ${embedding.model} · top ${retrieval.topK} · min score ${retrieval.minScore ?? "none"} · ≤ ${retrieval.maxContextTokens} tokens\n\n`,
      ),
  );
  const embedded = await orFail(embedder.embedDocuments(chunks.map((chunk) => chunk.content)));

  const questions = (["answer", "near_miss", "summary", "unrelated"] as const).flatMap((kind) =>
    CALIBRATION_QUESTIONS.filter((q) => ("answer" in q ? "answer" : q.kind) === kind)
      .slice(0, limit)
      .map((q) => ({ ...q, kind })),
  );

  const results: Result[] = [];
  for (const [index, item] of questions.entries()) {
    const expected = "answer" in item ? item.answer : undefined;
    const { vector } = await orFail(embedder.embedQuery(item.question));
    const matched = chunks
      .map((chunk, i) => ({ ...chunk, score: cosineSimilarity(vector, embedded.vectors[i] ?? []) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, retrieval.topK)
      .filter((chunk) => retrieval.minScore === undefined || chunk.score >= retrieval.minScore);
    const budget = passageTokenBudget({
      contextLength: llmConfig.contextLength,
      maxOutputTokens: llmConfig.maxOutputTokens,
      question: item.question,
      maxPassages: retrieval.topK,
      estimateMargin: DEFAULT_ESTIMATE_MARGIN,
    });
    const fitted = fitToBudget(mergePassages(matched), {
      maxTokens: Math.max(1, Math.min(retrieval.maxContextTokens, budget)),
    });
    const passages = fitted.passages.map((p) => ({
      filename: p.filename,
      pageNumber: p.pageNumber,
      text: p.text,
    }));
    const sources = fitted.passages.map((p) => `${p.documentId}/${p.pageNumber}`);
    const estimatedPromptTokens = buildAnswerMessages(item.question, passages).reduce(
      (sum, m) => sum + estimateTokens(m.content),
      0,
    );

    process.stderr.write(dim(`  ${index + 1}/${questions.length} ${item.question}\n`));
    let text = "";
    let done: AnswerDone | undefined;
    let error: string | undefined;
    try {
      for await (const event of generateAnswer(
        { llm },
        { question: item.question, passages, maxOutputTokens: llmConfig.maxOutputTokens },
      )) {
        if (event.type === "text") text += event.text;
        else if (event.type === "done") done = event;
      }
    } catch (caught) {
      if (!(caught instanceof LLMError)) throw caught;
      error = `${caught.kind}: ${caught.message}`;
      if (caught.kind === "network" || caught.kind === "model_not_found") fail(caught.message);
    }

    const declined = done?.outcome === "not_found" || done?.outcome === "no_passages";
    const right =
      expected !== undefined && done?.citations.some((n) => sources[n - 1] === expected);
    const verdict: Result["verdict"] = !done
      ? "error"
      : item.kind === "answer"
        ? declined || done.outcome === "cut_off"
          ? "missed"
          : right
            ? "right"
            : "wrong_citation"
        : declined
          ? "declined"
          : "answered_anyway";
    results.push({
      question: item.question,
      kind: item.kind,
      expected,
      sources,
      retrieved: expected !== undefined && sources.includes(expected),
      text,
      outcome: done?.outcome ?? "error",
      citations: done?.citations ?? [],
      invalidCitations: done?.invalidCitations ?? [],
      verdict,
      ...(error !== undefined && { error }),
      estimatedPromptTokens,
      promptTokens: done?.usage.promptTokens,
      outputTokens: done?.usage.outputTokens,
      firstTokenMs: done?.timings.firstTokenMs ?? null,
      generationMs: done?.timings.generationMs ?? null,
    });
  }
  process.stderr.write("\n");

  for (const kind of ["answer", "near_miss", "summary", "unrelated"] as const) {
    const rows = results.filter((r) => r.kind === kind);
    if (rows.length === 0) continue;
    process.stdout.write(`${bold(LABELS[kind])}\n`);
    for (const row of rows) {
      const cited = row.citations.map((n) => row.sources[n - 1] ?? `?${n}`).join(",");
      const detail =
        row.verdict === "error"
          ? (row.error ?? "")
          : `${row.outcome}${cited ? ` → ${cited}` : ""}${row.expected ? ` (want ${row.expected}${row.retrieved ? "" : ", not retrieved"})` : ""}`;
      process.stdout.write(`  ${MARKS[row.verdict]} ${row.question}  ${dim(detail)}\n`);
      const show =
        values.verbose || row.verdict === "answered_anyway" || row.verdict === "wrong_citation";
      if (show && row.text) process.stdout.write(dim(`      ${row.text.replace(/\s+/g, " ")}\n`));
    }
    process.stdout.write("\n");
  }

  const count = (kind: Kind | Kind[], verdicts: Result["verdict"][]) => {
    const kinds = Array.isArray(kind) ? kind : [kind];
    const rows = results.filter((r) => kinds.includes(r.kind));
    return `${rows.filter((r) => verdicts.includes(r.verdict)).length}/${rows.length}`;
  };
  const answerable = results.filter((r) => r.kind === "answer");
  const retrievedRows = answerable.filter((r) => r.retrieved);
  const ratios = results
    .filter((r) => r.promptTokens !== undefined && r.estimatedPromptTokens > 0)
    .map((r) => (r.promptTokens ?? 0) / r.estimatedPromptTokens)
    .sort((a, b) => a - b);
  const timed = results.filter((r) => r.firstTokenMs !== null && r.generationMs !== null);
  const firsts = timed.map((r) => r.firstTokenMs ?? 0).sort((a, b) => a - b);
  const speeds = timed
    .filter((r) => r.outputTokens !== undefined && (r.generationMs ?? 0) > 0)
    .map((r) => (r.outputTokens ?? 0) / ((r.generationMs ?? 1) / 1000))
    .sort((a, b) => a - b);
  const median = (xs: number[]) => xs[Math.floor(xs.length / 2)] ?? NaN;
  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

  process.stdout.write(
    `${bold("Summary")}\n` +
      `  answerable, right citation:          ${count("answer", ["right"])}` +
      `  (of those whose page was retrieved: ${retrievedRows.filter((r) => r.verdict === "right").length}/${retrievedRows.length})\n` +
      `  answerable, cited another page:      ${count("answer", ["wrong_citation"])}\n` +
      `  answerable, said not found / cut off: ${count("answer", ["missed"])}\n` +
      `  not answerable, said not found:      ${count(["near_miss", "summary", "unrelated"], ["declined"])}` +
      `  (near miss ${count("near_miss", ["declined"])}, summary ${count("summary", ["declined"])}, unrelated ${count("unrelated", ["declined"])})\n` +
      `  errors:                              ${results.filter((r) => r.verdict === "error").length}\n` +
      `  first words after (median, slowest): ${seconds(median(firsts))}, ${seconds(firsts.at(-1) ?? NaN)}  ${dim("reasoning included")}\n` +
      `  output speed (median):               ${median(speeds).toFixed(1)} tokens/s\n` +
      `  model's prompt tokens / estimate:    ${ratios[0]?.toFixed(2)} to ${ratios.at(-1)?.toFixed(2)}, median ${median(ratios).toFixed(2)}` +
      `  ${dim(`(margin ${DEFAULT_ESTIMATE_MARGIN} covers up to ${(1 / (1 - DEFAULT_ESTIMATE_MARGIN)).toFixed(2)})`)}\n`,
  );
  process.stdout.write(
    dim(
      "\n≈ marks an answer citing another page than the expected one: read it, it may still be right.\n" +
        "✗ under a not-answerable kind is an answer where none should be: read it for invented facts.\n",
    ),
  );

  if (values.json) {
    writeFileSync(values.json, `${JSON.stringify(results, null, 2)}\n`);
    process.stdout.write(dim(`Saved every result to ${values.json}\n`));
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
