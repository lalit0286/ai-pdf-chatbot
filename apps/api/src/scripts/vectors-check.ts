/**
 * Compares PostgreSQL with the vector store.
 *
 *   pnpm vectors:check            report only (the default)
 *   pnpm vectors:check --apply    also delete orphaned and stale vectors
 *
 * Reports READY documents with missing vectors (fix: vectors:reindex),
 * READY documents embedded with another model than the configured one
 * (needs reindex), vectors that match no current chunk (stale), and
 * vectors whose document no longer exists (orphaned).
 */
import { parseArgs } from "node:util";
import { applyCheck, checkVectors, type CheckReport } from "../processing/vector-maintenance";
import { bold, fail } from "./embedding-tool";
import { describeStore, openVectorTools } from "./vectors-tool";

export function formatCheck(report: CheckReport, apply: boolean): string {
  const lines = [`READY documents checked: ${report.checked}`];
  lines.push(`READY documents with missing vectors: ${report.missingVectors.length}`);
  for (const doc of report.missingVectors) {
    lines.push(
      `  ${doc.documentId}  ${doc.missing} of ${doc.chunks} chunks missing  ${doc.filename}`,
    );
  }
  lines.push(`Documents needing reindex (another embedding space): ${report.needsReindex.length}`);
  for (const doc of report.needsReindex) {
    lines.push(`  ${doc.documentId}  ${doc.embeddingSpace ?? "(none recorded)"}  ${doc.filename}`);
  }
  const stale = report.staleVectors.reduce((sum, doc) => sum + doc.count, 0);
  lines.push(`Stale vectors (no matching chunk, or another space): ${stale}`);
  for (const doc of report.staleVectors) lines.push(`  ${doc.documentId}  ${doc.count}`);
  lines.push(`Orphaned documents (vectors only, no document): ${report.orphanDocuments.length}`);
  for (const id of report.orphanDocuments) lines.push(`  ${id}`);

  const fixable = report.orphanDocuments.length + report.staleVectors.length;
  if (!apply) {
    lines.push(
      fixable > 0
        ? "Dry run: nothing deleted. Run with --apply to delete orphaned and stale vectors."
        : "Dry run: nothing to delete.",
    );
  }
  if (report.missingVectors.length + report.needsReindex.length > 0) {
    lines.push(bold("Missing vectors and model changes need: pnpm vectors:reindex --all --apply"));
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const { values } = (() => {
    try {
      return parseArgs({
        options: {
          apply: { type: "boolean", default: false },
          verbose: { type: "boolean", default: false },
        },
      });
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  })();
  const tools = await openVectorTools({ verbose: values.verbose });
  try {
    const { db, store, provider, env } = tools;
    process.stdout.write(
      `Vector store: ${describeStore(env)}\nEmbedding space: ${provider?.spaceId ?? "none configured"}\n`,
    );
    const report = await checkVectors({ db, store, embeddingSpace: provider?.spaceId });
    process.stdout.write(`${formatCheck(report, values.apply)}\n`);
    if (values.apply) {
      const removed = await applyCheck(store, report);
      process.stdout.write(
        `Deleted ${removed.orphanVectors} orphaned and ${removed.staleVectors} stale vector(s).\n`,
      );
    }
  } finally {
    await tools.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
