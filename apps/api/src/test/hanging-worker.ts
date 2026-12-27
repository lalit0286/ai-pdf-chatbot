// Test helper, run as its own process: a worker that claims a document and
// then hangs, so a test can SIGKILL it halfway through a job, like a crash or
// an out-of-memory kill. Reports "claimed" over IPC.
import { claimDocumentForProcessing, createDatabaseClient } from "@pdf-chat/database";
import { pino } from "pino";
import { PgBossJobQueue } from "../jobs/pg-boss-queue";
import { FAST_TIMINGS } from "./test-queue";

const databaseUrl = process.env["TEST_DATABASE_URL"];
if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required");
const db = createDatabaseClient(databaseUrl);
const queue = new PgBossJobQueue({
  connectionString: databaseUrl,
  logger: pino({ level: "silent" }),
  role: "worker",
  timings: FAST_TIMINGS,
});
await queue.start();
await queue.workProcessing(
  async ({ documentId }) => {
    await claimDocumentForProcessing(db, documentId);
    process.send?.("claimed");
    await new Promise(() => {}); // never finishes
  },
  { concurrency: 1 },
);
process.send?.("ready");
