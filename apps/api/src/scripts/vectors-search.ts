// Learning tool: the same search as POST /api/search, from the command
// line. It embeds the question with the configured provider, searches the
// user's vectors, drops matches below the minimum score, joins neighbouring
// chunks into passages and prints them with their scores and timings.
//
//   pnpm vectors:search --user <email or id> "your question" [--document <id> ...]
//                       [--top 5] [--min-score 0.33]
//
// No answer is generated: that is Phase 9.
import { parseArgs } from "node:util";
import { MAX_TOP_K, VectorStoreError } from "@pdf-chat/ai-core";
import { findUserByEmail, findUserById } from "@pdf-chat/database";
import { pino } from "pino";
import { resolveRetrievalSettings } from "../modules/search/search-config";
import { createSearchService } from "../modules/search/search.service";
import { AppError } from "../utils/app-error";
import { bold, dim, fail, score, warnAboutDataLeaving } from "./embedding-tool";
import { describeStore, openVectorTools, UUID } from "./vectors-tool";

const USAGE = `Usage: pnpm vectors:search --user <email or id> "question" [options]

Options:
  --document <id>   search only this document (repeat for several)
  --top N           how many chunks to fetch (default RETRIEVAL_TOP_K, at most ${MAX_TOP_K})
  --min-score X     drop chunks scoring below X (cosine similarity, -1 to 1);
                    default RETRIEVAL_MIN_SCORE, or the model's measured value
  --verbose         also log each request
  --help            show this help

The question is sent to the embedding provider configured in .env. Only the
user's READY documents embedded with that same provider and model are searched.`;

const PREVIEW = 240;

const REASONS = {
  processing: "still being processed",
  failed: "processing failed",
  needs_reindex: "embedded with another model: run pnpm vectors:reindex --all",
} as const;

async function main(): Promise<void> {
  const { values, positionals } = (() => {
    try {
      return parseArgs({
        allowPositionals: true,
        options: {
          user: { type: "string" },
          document: { type: "string", multiple: true },
          top: { type: "string" },
          "min-score": { type: "string" },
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
  const question = positionals.join(" ").trim();
  if (!values.user || !question) fail("Give --user and a question.", USAGE);
  const topK = values.top === undefined ? undefined : Number(values.top);
  if (topK !== undefined && (!Number.isInteger(topK) || topK < 1 || topK > MAX_TOP_K)) {
    fail(`--top must be a whole number from 1 to ${MAX_TOP_K}`);
  }
  const minScore = values["min-score"] === undefined ? undefined : Number(values["min-score"]);
  if (minScore !== undefined && !(minScore >= -1 && minScore <= 1)) {
    fail("--min-score must be a number from -1 to 1");
  }
  const requested = values.document;
  if (requested?.some((id) => !UUID.test(id))) fail("--document must be a document ID (a UUID).");

  const tools = await openVectorTools({ verbose: values.verbose });
  try {
    const { db, store, provider, config, env } = tools;
    if (!provider || !config) {
      fail(
        "No embedding provider is configured (EMBEDDING_PROVIDER): nothing could have been embedded.",
      );
    }
    const user = UUID.test(values.user)
      ? await findUserById(db, values.user)
      : await findUserByEmail(db, values.user);
    if (!user) fail("No such user.");

    const configured = resolveRetrievalSettings(env, config);
    const settings = {
      ...configured,
      ...(topK !== undefined && { topK }),
      ...(minScore !== undefined && { minScore, minScoreSource: "environment" as const }),
    };
    const search = createSearchService({
      db,
      provider,
      store,
      settings,
      logger: pino({ level: values.verbose ? "info" : "silent" }, pino.destination(2)),
    });

    process.stdout.write(
      `${dim(`User ${user.email} · store ${describeStore(env)}`)}\n` +
        `${dim(`Embedding space ${provider.spaceId}`)}\n\n`,
    );
    warnAboutDataLeaving(config, "The question");
    const result = await search.search(user.id, {
      question,
      ...(requested && { documentIds: requested }),
    });

    for (const document of result.notSearched) {
      process.stderr.write(`Not searched: ${document.filename} (${REASONS[document.reason]})\n`);
    }
    const minimum =
      settings.minScore === undefined
        ? "no minimum score"
        : `minimum score ${settings.minScore} (${settings.minScoreSource})`;
    process.stdout.write(
      `${bold(`Question: ${question}`)}\n` +
        dim(
          `${result.searchedDocuments} document(s) searched · top ${settings.topK} · ${minimum}`,
        ) +
        "\n\n",
    );
    if (result.status === "no_documents") {
      process.stdout.write("Nothing to search: no READY documents in this embedding space.\n");
      return;
    }
    if (result.status === "no_relevant_matches") {
      process.stdout.write(
        `No passage reached the minimum score. The closest scored ${
          result.bestScore === null ? "nothing" : result.bestScore.toFixed(3)
        }: the documents probably don't cover this question.\n`,
      );
    }
    result.passages.forEach((passage, index) => {
      const chunks =
        passage.firstChunkIndex === passage.lastChunkIndex
          ? `chunk ${passage.firstChunkIndex}`
          : `chunks ${passage.firstChunkIndex}-${passage.lastChunkIndex} joined`;
      const text = passage.text.replace(/\s+/g, " ");
      const preview = text.length > PREVIEW ? `${text.slice(0, PREVIEW)}…` : text;
      process.stdout.write(
        `${String(index + 1).padStart(2)}. ${score(passage.score)}  ${passage.filename} · page ${passage.pageNumber} · ${chunks}\n    ${dim(preview)}\n`,
      );
    });
    process.stdout.write(
      `\nEmbedding the question: ${result.timings.embeddingMs} ms · searching ${store.kind}: ${result.timings.searchMs} ms · total ${result.timings.totalMs} ms\n` +
        dim(
          "Scores are cosine similarity: higher is closer. What counts as a good score depends on the model;\n" +
            "compare scores within one question, not across models.\n",
        ),
    );
  } catch (error) {
    if (error instanceof AppError) fail(error.message);
    if (error instanceof VectorStoreError) fail(`Vector store: ${error.message}`);
    throw error;
  } finally {
    await tools.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
