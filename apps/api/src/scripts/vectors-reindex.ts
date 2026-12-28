/**
 * Embeds documents again: those whose vectors are missing, or come from
 * another embedding model or settings than the configured one.
 *
 *   pnpm vectors:reindex --all                  report only (the default)
 *   pnpm vectors:reindex --document <id>        one document
 *   pnpm vectors:reindex --all --apply          queue the work for the worker
 *   pnpm vectors:reindex --all --force --apply  re-embed every chunk, even stored ones
 *
 * The report shows what would be sent to the provider: documents, chunks and
 * an estimate of the input tokens. --apply sets each document back to
 * "Text extracted" and queues its embedding; the worker does the rest, and
 * only sends the chunks still missing a vector in the configured space.
 */
import { parseArgs } from "node:util";
import { pino } from "pino";
import { PgBossJobQueue } from "../jobs/pg-boss-queue";
import { applyReindex, planReindex, type ReindexPlan } from "../processing/vector-maintenance";
import { bold, dim, fail } from "./embedding-tool";
import { describeStore, openVectorTools, UUID } from "./vectors-tool";

const USAGE = `Usage: pnpm vectors:reindex (--all | --document <id>) [--force] [--apply]

  --all            every document with chunks
  --document <id>  one document
  --force          embed every chunk again, even those with a vector in this space
  --apply          queue the work (without it, only report)
  --verbose        log more`;

export function formatPlan(plan: ReindexPlan, apply: boolean): string {
  const lines = [`Embedding space: ${plan.embeddingSpace}`];
  for (const item of plan.items) {
    const what =
      item.action === "embed"
        ? `${item.toEmbed} of ${item.chunks} chunks to embed, ~${item.estimatedTokens.toLocaleString("en-US")} tokens`
        : item.action === "busy"
          ? "skipped: being processed right now"
          : "up to date";
    lines.push(`  ${item.documentId}  ${item.status.padEnd(10)} ${what}  ${dim(item.filename)}`);
  }
  const { documents, chunks, estimatedTokens } = plan.totals;
  lines.push(
    bold(
      `Would send ${chunks.toLocaleString("en-US")} chunks from ${documents} document(s), about ${estimatedTokens.toLocaleString("en-US")} input tokens (an estimate).`,
    ),
  );
  if (!apply) {
    lines.push(
      documents > 0
        ? "Dry run: nothing changed. Run again with --apply to queue it for the worker."
        : "Dry run: nothing to do.",
    );
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const { values } = (() => {
    try {
      return parseArgs({
        options: {
          all: { type: "boolean", default: false },
          document: { type: "string" },
          force: { type: "boolean", default: false },
          apply: { type: "boolean", default: false },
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
  if (values.all === (values.document !== undefined)) fail("Give --all or --document <id>.", USAGE);
  if (values.document !== undefined && !UUID.test(values.document)) {
    fail("--document must be a document ID (a UUID).");
  }

  const tools = await openVectorTools({ verbose: values.verbose });
  try {
    const { provider, config, db, store, env } = tools;
    if (!provider || !config) {
      fail(
        "No embedding provider is configured (EMBEDDING_PROVIDER): there is nothing to reindex with.",
      );
    }
    process.stdout.write(`Vector store: ${describeStore(env)}\n`);
    const plan = await planReindex({
      db,
      store,
      embeddingSpace: provider.spaceId,
      formatDocument: (text) => config.inputFormat.format(text, "document"),
      ...(values.document && { documentId: values.document }),
      force: values.force,
    });
    if (values.document && plan.items.length === 0) {
      fail("No such document, or it has no chunks yet.");
    }
    process.stdout.write(`${formatPlan(plan, values.apply)}\n`);
    if (values.apply && plan.totals.documents > 0) {
      const queue = new PgBossJobQueue({
        connectionString: env.DATABASE_URL,
        logger: pino({ level: "error" }),
        role: "api",
      });
      await queue.start();
      try {
        const results = await applyReindex({ db, store, queue }, plan);
        process.stdout.write(
          `Queued ${results.queued} document(s) for the worker` +
            (results.busy > 0 ? `; ${results.busy} became busy meanwhile and were skipped` : "") +
            ".\n",
        );
      } finally {
        await queue.stop({ graceful: false });
      }
    }
  } finally {
    await tools.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
