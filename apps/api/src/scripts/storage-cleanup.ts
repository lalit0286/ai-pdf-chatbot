/**
 * Finds stored files without a document row, partial uploads left by a crash,
 * and document rows whose file is missing.
 *
 *   pnpm storage:cleanup                   report only (the default)
 *   pnpm storage:cleanup --apply           also delete orphan and partial files
 *   pnpm storage:cleanup --min-age-minutes=120
 *
 * Files younger than the minimum age (default 60 minutes) are skipped: they
 * may belong to an upload in progress. Rows without files are never deleted.
 */
import { parseArgs } from "node:util";
import { createDatabaseClient } from "@pdf-chat/database";
import { loadEnv } from "../config/env";
import { createFileStorage } from "../storage/create-file-storage";
import {
  applyCleanup,
  DEFAULT_MIN_AGE_MS,
  inspectStorage,
  type StorageReport,
} from "../modules/documents/storage-cleanup";

function formatBytes(bytes: number): string {
  return bytes < 1024 ** 2 ? `${bytes} B` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

export function formatReport(report: StorageReport, apply: boolean): string {
  const lines: string[] = [];
  const orphanBytes = report.orphanFiles.reduce((sum, file) => sum + file.size, 0);
  lines.push(
    `Files without a document: ${report.orphanFiles.length} (${formatBytes(orphanBytes)})`,
  );
  for (const file of report.orphanFiles) lines.push(`  ${file.key}`);
  lines.push(`Partial uploads left behind: ${report.staleIncomplete.length}`);
  for (const part of report.staleIncomplete) lines.push(`  .incoming/${part.key}`);
  lines.push(`Documents whose file is missing: ${report.missingFiles.length}`);
  for (const row of report.missingFiles) {
    lines.push(`  document ${row.documentId} (user ${row.userId}): ${row.storageKey}`);
  }
  lines.push(`Skipped as too recent (may be uploads in progress): ${report.skippedRecent}`);
  if (!apply) {
    const deletable = report.orphanFiles.length + report.staleIncomplete.length;
    lines.push(
      deletable > 0
        ? `Dry run: nothing deleted. Run with --apply to delete ${deletable} file(s).`
        : "Dry run: nothing to delete.",
    );
  }
  if (report.missingFiles.length > 0) {
    lines.push(
      "Documents with missing files are not deleted: restore the files or delete those documents.",
    );
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      apply: { type: "boolean", default: false },
      "min-age-minutes": { type: "string" },
    },
  });
  const minutes = values["min-age-minutes"];
  const minAgeMs = minutes === undefined ? DEFAULT_MIN_AGE_MS : Number(minutes) * 60_000;
  if (!Number.isFinite(minAgeMs) || minAgeMs < 0) {
    throw new Error("--min-age-minutes must be a number of minutes, 0 or more");
  }

  const env = loadEnv(process.env);
  const db = createDatabaseClient(env.DATABASE_URL);
  try {
    const storage = await createFileStorage(env);
    const report = await inspectStorage({ db, storage, minAgeMs });
    process.stdout.write(
      `Storage: ${env.STORAGE_LOCAL_DIR}\n${formatReport(report, values.apply)}\n`,
    );
    if (values.apply) {
      const result = await applyCleanup({ db, storage }, report);
      process.stdout.write(
        `Deleted ${result.deletedFiles} orphan file(s) and ${result.deletedIncomplete} partial upload(s).\n`,
      );
    }
  } finally {
    await db.$disconnect();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
