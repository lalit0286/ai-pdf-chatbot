// Learning tool: measures where the configured embedding model scores
// relevant and irrelevant chunks, to choose RETRIEVAL_MIN_SCORE. No database
// or vector store: it chunks a built-in set of short documents with the
// app's own chunker, embeds them and a set of questions, and compares.
//
//   pnpm retrieval:calibrate [--verbose]
//
// The README's "Choosing the minimum score" explains how to read the result.
import { parseArgs } from "node:util";
import { characters, chunkPages, cosineSimilarity, DEFAULT_CHUNKING } from "@pdf-chat/ai-core";
import { CALIBRATION_DOCUMENTS, CALIBRATION_QUESTIONS } from "./calibration-set";
import {
  bold,
  dim,
  fail,
  orFail,
  providerFromEnv,
  score,
  warnAboutDataLeaving,
} from "./embedding-tool";

const USAGE = `Usage: pnpm retrieval:calibrate [--verbose]

Embeds a built-in set of short documents and questions with the provider
configured in .env, and prints the scores that separate relevant chunks from
unrelated ones, with a suggested RETRIEVAL_MIN_SCORE.`;

interface Row {
  question: string;
  kind: "answer" | "near_miss" | "summary" | "unrelated";
  expected: string | undefined;
  top: { id: string; score: number };
  /** The expected page's score, for answerable questions. */
  right: number | undefined;
}

const KIND_LABELS = {
  answer: "Answerable (the right page should score high)",
  near_miss: "Same subject, not answered by the documents",
  summary: "About the whole document",
  unrelated: "Unrelated to every document",
} as const;

async function main(): Promise<void> {
  const { values } = (() => {
    try {
      return parseArgs({
        options: {
          verbose: { type: "boolean", default: false },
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
  const { provider, config } = providerFromEnv({ verbose: values.verbose });
  warnAboutDataLeaving(config, "The built-in documents and questions");

  const chunks = CALIBRATION_DOCUMENTS.flatMap((document) =>
    chunkPages(
      document.pages.map((text, i) => ({ pageNumber: i + 1, text })),
      { ...DEFAULT_CHUNKING, length: characters },
    ).map((chunk) => ({ id: `${document.name}/${chunk.pageNumber}`, text: chunk.text })),
  );
  process.stdout.write(
    dim(
      `${config.provider} · ${config.model} · ${config.dimensions} dimensions · ${chunks.length} chunks · ${CALIBRATION_QUESTIONS.length} questions\n\n`,
    ),
  );
  const embedded = await orFail(provider.embedDocuments(chunks.map((chunk) => chunk.text)));

  const rows: Row[] = [];
  for (const item of CALIBRATION_QUESTIONS) {
    const { vector } = await orFail(provider.embedQuery(item.question));
    const scored = chunks
      .map((chunk, i) => ({
        id: chunk.id,
        score: cosineSimilarity(vector, embedded.vectors[i] ?? []),
      }))
      .sort((a, b) => b.score - a.score);
    const top = scored[0];
    if (!top) fail("No chunks to compare.");
    const expected = "answer" in item ? item.answer : undefined;
    rows.push({
      question: item.question,
      kind: "answer" in item ? "answer" : item.kind,
      expected,
      top,
      right: expected === undefined ? undefined : scored.find((s) => s.id === expected)?.score,
    });
  }

  for (const kind of ["answer", "near_miss", "summary", "unrelated"] as const) {
    process.stdout.write(`${bold(KIND_LABELS[kind])}\n`);
    for (const row of rows.filter((r) => r.kind === kind)) {
      const mark = row.expected === undefined ? " " : row.top.id === row.expected ? "✓" : "✗";
      const shown = row.right ?? row.top.score;
      const where = row.expected ?? row.top.id;
      process.stdout.write(`  ${mark} ${score(shown)}  ${dim(where.padEnd(10))} ${row.question}\n`);
    }
    process.stdout.write("\n");
  }

  const answerable = rows.filter((r) => r.kind === "answer");
  const rights = answerable.map((r) => r.right ?? -1);
  const lowestRight = Math.min(...rights);
  const unrelatedRows = rows.filter((r) => r.kind === "unrelated");
  const highestUnrelated = Math.max(...unrelatedRows.map((r) => r.top.score));
  const highestNear = Math.max(
    ...rows.filter((r) => r.kind === "near_miss").map((r) => r.top.score),
  );
  const firsts = answerable.filter((r) => r.top.id === r.expected).length;

  process.stdout.write(
    `${bold("Summary")}\n` +
      `  right page ranked first:                 ${firsts}/${answerable.length}\n` +
      `  lowest score of a right page:            ${score(lowestRight)}\n` +
      `  highest score, unrelated question:       ${score(highestUnrelated)}\n` +
      `  highest score, same-subject near miss:   ${score(highestNear)}\n\n`,
  );
  if (highestUnrelated < lowestRight) {
    const suggested = Math.floor(((highestUnrelated + lowestRight) / 2) * 100) / 100;
    process.stdout.write(
      `Suggested RETRIEVAL_MIN_SCORE=${suggested}: halfway between the two, rounded down (a weak\n` +
        `extra passage costs less than a missed right one).\n`,
    );
  } else {
    process.stdout.write(
      "Unrelated questions score as high as right pages with this model: a minimum score would\n" +
        "drop right answers. Leave RETRIEVAL_MIN_SCORE unset and rely on top K.\n",
    );
  }
  process.stdout.write(
    dim(
      "Near misses usually overlap the right pages: an embedding measures topic, not whether a\n" +
        "passage answers the question. Judging that is the language model's job (Phase 9).\n",
    ),
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
