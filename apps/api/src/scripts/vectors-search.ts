// Learning tool: a semantic search over the vectors the worker actually
// stored, for one user, as Phase 8 retrieval will do it. It embeds the
// question with the configured provider, searches the configured vector
// store, and prints the closest chunks with their scores and timings.
//
//   pnpm vectors:search --user <email or id> "your question" [--document <id> ...]
//                       [--top 5] [--min-score 0.3]
//
// No answer is generated: that is Phase 8 and 9.
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { DEFAULT_TOP_K, MAX_TOP_K, VectorStoreError } from "@pdf-chat/ai-core";
import {
  findChunksForUser,
  findUserByEmail,
  findUserById,
  listReadyDocuments,
} from "@pdf-chat/database";
import {
  bold,
  describeCall,
  dim,
  fail,
  orFail,
  score,
  warnAboutDataLeaving,
} from "./embedding-tool";
import { describeStore, openVectorTools, UUID } from "./vectors-tool";

const USAGE = `Usage: pnpm vectors:search --user <email or id> "question" [options]

Options:
  --document <id>   search only this document (repeat for several)
  --top N           how many chunks to show (default ${DEFAULT_TOP_K}, at most ${MAX_TOP_K})
  --min-score X     hide chunks scoring below X (cosine similarity, -1 to 1)
  --verbose         also log each request
  --help            show this help

The question is sent to the embedding provider configured in .env. Only the
user's READY documents embedded with that same provider and model are searched.`;

const PREVIEW = 160;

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
  const topK = values.top === undefined ? DEFAULT_TOP_K : Number(values.top);
  if (!Number.isInteger(topK) || topK < 1 || topK > MAX_TOP_K) {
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

    // Only the user's READY documents, and only those embedded in the
    // configured space: another model's vectors would give meaningless scores.
    const ready = await listReadyDocuments(db, user.id, requested);
    const searchable = ready.filter((doc) => doc.embeddingSpace === provider.spaceId);
    const stale = ready.filter((doc) => doc.embeddingSpace !== provider.spaceId);
    if (requested) {
      const found = new Set(ready.map((doc) => doc.id));
      const unknown = requested.filter((id) => !found.has(id));
      if (unknown.length > 0) {
        process.stderr.write(
          `Not searched (not this user's, missing, or not READY): ${unknown.join(", ")}\n`,
        );
      }
    }
    if (stale.length > 0) {
      process.stderr.write(
        `Needs reindexing, not searched (embedded with another model or settings): ${stale
          .map((doc) => doc.filename)
          .join(", ")}\n  Run: pnpm vectors:reindex --all\n`,
      );
    }
    process.stdout.write(
      `${dim(`User ${user.email} · ${searchable.length} searchable document(s) · store ${describeStore(env)}`)}\n` +
        `${dim(`Embedding space ${provider.spaceId}`)}\n\n`,
    );
    if (searchable.length === 0) {
      process.stdout.write("Nothing to search: no READY documents in this embedding space.\n");
      return;
    }

    warnAboutDataLeaving(config, "The question");
    const embedStart = performance.now();
    const query = await orFail(provider.embedQuery(question));
    const embedMs = performance.now() - embedStart;

    const searchStart = performance.now();
    const matches = await store.search({
      userId: user.id,
      embeddingSpace: provider.spaceId,
      vector: query.vector,
      documentIds: searchable.map((doc) => doc.id),
      topK,
      ...(minScore !== undefined && { minScore }),
    });
    const searchMs = performance.now() - searchStart;

    // Text comes from PostgreSQL, scoped to the user again.
    const chunks = new Map(
      (
        await findChunksForUser(
          db,
          user.id,
          matches.map((match) => match.chunkId),
        )
      ).map((chunk) => [chunk.id, chunk]),
    );
    process.stdout.write(`${bold(`Question: ${question}`)}\n\n`);
    if (matches.length === 0) process.stdout.write("No chunks matched.\n");
    matches.forEach((match, index) => {
      const chunk = chunks.get(match.chunkId);
      const preview = chunk
        ? chunk.content.replace(/\s+/g, " ").slice(0, PREVIEW) +
          (chunk.content.length > PREVIEW ? "…" : "")
        : "(chunk not found in the database: run pnpm vectors:check)";
      const where = chunk
        ? `${chunk.filename} · page ${chunk.pageNumber} · chunk ${chunk.chunkIndex}`
        : match.documentId;
      process.stdout.write(
        `${String(index + 1).padStart(2)}. ${score(match.score)}  ${where}\n    ${dim(preview)}\n`,
      );
    });
    process.stdout.write(
      `\nEmbedding the question: ${describeCall(query, embedMs)}\n` +
        `Searching ${store.kind}: ${Math.round(searchMs)} ms (exact search over this user's vectors)\n` +
        dim(
          "Scores are cosine similarity: higher is closer. What counts as a good score depends on the model;\n" +
            "compare scores within one question, not across models.\n",
        ),
    );
  } catch (error) {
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
