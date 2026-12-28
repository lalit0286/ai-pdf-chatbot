// Background processing against the real test database, real files and the
// real PDF extractor: success, temporary and permanent failures, running
// twice, a worker killed halfway, deletion during processing, recovery.
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { characters, CHUNKER_VERSION } from "@pdf-chat/ai-core";
import { createDatabaseClient, saveExtraction } from "@pdf-chat/database";
import { resetDatabase, resolveTestDatabaseUrl } from "@pdf-chat/database/testing";
import { pino } from "pino";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PdfjsExtractor } from "../extraction/pdfjs-extractor";
import type { JobAttempt } from "../jobs/job-queue";
import type { PgBossJobQueue } from "../jobs/pg-boss-queue";
import { newStorageKey } from "../modules/documents/documents.service";
import type { FileStorage } from "../storage/file-storage";
import { buildPdf, makePdf, makeTextPdf } from "../test/pdf-fixtures";
import { clearJobs, queuedJobs, startTestQueue } from "../test/test-queue";
import { createTestStorage, type TestStorage } from "../test/test-storage";
import { createDocumentProcessor, MAX_PROCESSING_ATTEMPTS } from "./document-processor";
import { EXTRACTION_FAILURE_MESSAGES, FAILURE_MESSAGES } from "./failure-messages";
import { sweepUnfinishedDocuments } from "./recovery-sweep";

const databaseUrl = resolveTestDatabaseUrl(process.env);
const db = createDatabaseClient(databaseUrl);
const extractor = new PdfjsExtractor({ memoryLimitMb: 512 });
const LIMITS = { maxPages: 20, timeoutMs: 20_000, maxTextChars: 1_000_000 };
const CHUNKING = { size: 200, overlap: 40, length: characters };

let t: TestStorage;
let logs: string[];
let queue: PgBossJobQueue;
/** Worker queues started by a test, stopped after it. */
let workers: PgBossJobQueue[];

beforeAll(async () => {
  queue = await startTestQueue(databaseUrl, "worker");
});
afterAll(async () => {
  await queue.stop({ graceful: false });
  await db.$disconnect();
});
beforeEach(async () => {
  await resetDatabase(db);
  await clearJobs(db);
  t = await createTestStorage();
  logs = [];
  workers = [];
});
afterEach(async () => {
  await Promise.all(workers.map((worker) => worker.stop({ graceful: false })));
  await t.remove();
});

/** A worker process's queue, running `handler`, for this test only. */
async function startWorker(handler: ReturnType<typeof processor>): Promise<void> {
  const worker = await startTestQueue(databaseUrl, "worker");
  workers.push(worker);
  await worker.workProcessing(handler, { concurrency: 2 });
}

function processor(storage: FileStorage = t.storage) {
  const logger = pino({ level: "trace" }, { write: (line: string) => void logs.push(line) });
  return createDocumentProcessor({
    db,
    storage,
    extractor,
    logger,
    limits: LIMITS,
    chunking: CHUNKING,
    queue,
  });
}

const FIRST_ATTEMPT: JobAttempt = {
  retryCount: 0,
  retryLimit: 4,
  signal: new AbortController().signal,
};
const LAST_ATTEMPT: JobAttempt = { ...FIRST_ATTEMPT, retryCount: 4 };

async function newDocument(pdf: Buffer): Promise<string> {
  const user = await db.user.create({
    data: { name: "Ann", email: `${randomUUID()}@example.test`, passwordHash: "not-a-real-hash" },
  });
  const storageKey = newStorageKey();
  await t.storage.save(storageKey, Readable.from([pdf]));
  const document = await db.document.create({
    data: {
      userId: user.id,
      filename: "report.pdf",
      originalFilename: "report.pdf",
      mimeType: "application/pdf",
      fileSize: pdf.length,
      storageKey,
    },
  });
  return document.id;
}

const documentRow = (id: string) => db.document.findUnique({ where: { id } });
const chunksOf = (documentId: string) =>
  db.documentChunk.findMany({ where: { documentId }, orderBy: { chunkIndex: "asc" } });

async function waitFor(condition: () => Promise<boolean>, what: string, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Storage whose reads fail `times` times with a disk-like error, then work. */
function flakyStorage(times: number): FileStorage {
  let failures = 0;
  return new Proxy(t.storage, {
    get(target, property, receiver) {
      if (property === "read" && failures < times) {
        return () => {
          failures += 1;
          return Promise.reject(Object.assign(new Error("EIO: i/o error"), { code: "EIO" }));
        };
      }
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
}

// --- success -----------------------------------------------------------------

describe("processing a document", () => {
  it("extracts, cleans and chunks every page, and ends at EXTRACTED", async () => {
    const id = await newDocument(makeTextPdf(3));
    await processor()({ documentId: id }, FIRST_ATTEMPT);

    const row = await documentRow(id);
    expect(row).toMatchObject({
      status: "EXTRACTED",
      pageCount: 3,
      processingError: null,
      processingAttempts: 1,
      chunkingSettings: {
        size: 200,
        overlap: 40,
        lengthUnit: "characters",
        version: CHUNKER_VERSION,
      },
    });
    expect(row?.processedAt).toBeInstanceOf(Date);

    const chunks = await chunksOf(id);
    expect(chunks.map((chunk) => chunk.chunkIndex)).toEqual(chunks.map((_, i) => i));
    expect(new Set(chunks.map((chunk) => chunk.pageNumber))).toEqual(new Set([1, 2, 3]));
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(200);
      expect(chunk.length).toBe([...chunk.content].length);
      expect(chunk.endOffset - chunk.startOffset).toBe(chunk.content.length);
      // Every chunk stays on its page: the text says which page it came from.
      expect(chunk.content).not.toMatch(new RegExp(`Page (?!${chunk.pageNumber} )\\d+ paragraph`));
    }
    // Cleaning joined each paragraph's two lines with a space.
    expect(chunks[0]?.content).toContain("split. It continues on a second line");
  });

  it("logs ids and counts, never the document's text", async () => {
    const id = await newDocument(makeTextPdf(2));
    await processor()({ documentId: id }, FIRST_ATTEMPT);
    const all = logs.join("\n");
    expect(all).toContain(id);
    expect(all).toContain("document text extracted");
    expect(all).not.toMatch(/paragraph|plain words|second line/);
  });

  it("runs end to end through the real queue and worker", async () => {
    const id = await newDocument(makeTextPdf(2));
    await startWorker(processor());
    await queue.enqueueProcessing(id);
    await waitFor(async () => (await documentRow(id))?.status === "EXTRACTED", "EXTRACTED");
    await waitFor(
      async () => (await queuedJobs(db)).every((job) => job.state === "completed"),
      "the job to complete",
    );
    expect((await chunksOf(id)).length).toBeGreaterThan(0);
  });
});

// --- failures ------------------------------------------------------------------

describe("permanent failures: FAILED at once, with a readable message, no retry", () => {
  it.each([
    [
      "a corrupt file",
      () => Buffer.from("%PDF-1.7\nnot really a pdf\n%%EOF"),
      EXTRACTION_FAILURE_MESSAGES.corrupt,
    ],
    [
      "a password-protected PDF",
      () => buildPdf({ pages: [{ lines: ["secret"] }], passwordProtected: true }),
      EXTRACTION_FAILURE_MESSAGES.password_protected,
    ],
    [
      "a scanned PDF with no text layer",
      () => buildPdf({ pages: [{ image: true }, { image: true, lines: ["7"] }] }),
      FAILURE_MESSAGES.scanned,
    ],
    [
      "too many pages",
      () => makeTextPdf(LIMITS.maxPages + 1, 1),
      `This PDF has more than ${LIMITS.maxPages} pages, the most that can be processed.`,
    ],
  ])("%s", async (_name, pdf, message) => {
    const id = await newDocument(pdf());
    // Resolves even on the first attempt: the job completes, nothing retries.
    await expect(processor()({ documentId: id }, FIRST_ATTEMPT)).resolves.toBeUndefined();
    const row = await documentRow(id);
    expect(row).toMatchObject({ status: "FAILED", processingError: message });
    expect(await chunksOf(id)).toEqual([]);
  });

  it("keeps the page count of a scanned PDF, and says nothing technical", async () => {
    const id = await newDocument(buildPdf({ pages: [{ image: true }, { image: true }] }));
    await processor()({ documentId: id }, FIRST_ATTEMPT);
    const row = await documentRow(id);
    expect(row?.pageCount).toBe(2);
    expect(row?.processingError).not.toMatch(/exception|error:|stack|\.ts|pdfjs/i);
  });

  it("marks a document whose file is missing as FAILED", async () => {
    const id = await newDocument(makePdf());
    const row = await documentRow(id);
    await t.storage.delete(row?.storageKey ?? "");
    await processor()({ documentId: id }, FIRST_ATTEMPT);
    expect(await documentRow(id)).toMatchObject({
      status: "FAILED",
      processingError: FAILURE_MESSAGES.fileMissing,
    });
  });
});

describe("temporary failures: retried, and FAILED only when retries run out", () => {
  it("throws so the queue retries, then succeeds on the next attempt", async () => {
    const id = await newDocument(makeTextPdf(1));
    const flaky = processor(flakyStorage(1));
    await expect(flaky({ documentId: id }, FIRST_ATTEMPT)).rejects.toThrow(
      /temporary processing failure: Error EIO/,
    );
    expect((await documentRow(id))?.status).toBe("PROCESSING");

    await flaky({ documentId: id }, { ...FIRST_ATTEMPT, retryCount: 1 });
    expect(await documentRow(id)).toMatchObject({ status: "EXTRACTED", processingAttempts: 2 });
  });

  it("is retried by the real queue with backoff", async () => {
    const id = await newDocument(makeTextPdf(1));
    await startWorker(processor(flakyStorage(1)));
    await queue.enqueueProcessing(id);
    await waitFor(async () => (await documentRow(id))?.status === "EXTRACTED", "EXTRACTED");
    expect((await documentRow(id))?.processingAttempts).toBe(2);
    expect((await queuedJobs(db))[0]?.retryCount).toBe(1);
  });

  it("marks the document FAILED on the last attempt instead of throwing", async () => {
    const id = await newDocument(makeTextPdf(1));
    await expect(
      processor(flakyStorage(1))({ documentId: id }, LAST_ATTEMPT),
    ).resolves.toBeUndefined();
    expect(await documentRow(id)).toMatchObject({
      status: "FAILED",
      processingError: FAILURE_MESSAGES.gaveUp,
    });
  });

  it("gives up for good after too many attempts in total", async () => {
    const id = await newDocument(makeTextPdf(1));
    await db.document.update({
      where: { id },
      data: { processingAttempts: MAX_PROCESSING_ATTEMPTS },
    });
    await processor()({ documentId: id }, FIRST_ATTEMPT);
    expect(await documentRow(id)).toMatchObject({
      status: "FAILED",
      processingError: FAILURE_MESSAGES.gaveUp,
    });
  });
});

// --- idempotency ----------------------------------------------------------------

describe("running a job twice", () => {
  it("leaves one correct set of chunks when a finished job is delivered again", async () => {
    const id = await newDocument(makeTextPdf(2));
    const run = processor();
    await run({ documentId: id }, FIRST_ATTEMPT);
    const first = await chunksOf(id);

    // A worker that saved its chunks but died before telling the queue: the
    // job is delivered again while the document is still PROCESSING.
    await db.document.update({ where: { id }, data: { status: "PROCESSING" } });
    await run({ documentId: id }, { ...FIRST_ATTEMPT, retryCount: 1 });

    const second = await chunksOf(id);
    const strip = (chunks: typeof first) =>
      chunks.map(({ id: _id, createdAt: _at, ...rest }) => rest);
    expect(strip(second)).toEqual(strip(first));
    expect((await documentRow(id))?.status).toBe("EXTRACTED");
  });

  it("does nothing for a document that is already extracted", async () => {
    const id = await newDocument(makeTextPdf(1));
    const run = processor();
    await run({ documentId: id }, FIRST_ATTEMPT);
    const before = await chunksOf(id);
    await run({ documentId: id }, FIRST_ATTEMPT);
    expect(await chunksOf(id)).toEqual(before);
    expect((await documentRow(id))?.processingAttempts).toBe(1);
  });

  it("leaves one set even if two runs overlap (the queue prevents this; the database copes)", async () => {
    const id = await newDocument(makeTextPdf(3));
    const run = processor();
    await Promise.all([
      run({ documentId: id }, FIRST_ATTEMPT),
      run({ documentId: id }, FIRST_ATTEMPT),
    ]);
    const chunks = await chunksOf(id);
    expect(chunks.map((chunk) => chunk.chunkIndex)).toEqual(chunks.map((_, i) => i));

    const single = await newDocument(makeTextPdf(3));
    await run({ documentId: single }, FIRST_ATTEMPT);
    expect(chunks).toHaveLength((await chunksOf(single)).length);
  });
});

// --- deletion ----------------------------------------------------------------------

describe("a document deleted during processing", () => {
  it("is skipped if deleted before the job starts", async () => {
    const id = await newDocument(makeTextPdf(1));
    await db.document.delete({ where: { id } });
    await expect(processor()({ documentId: id }, FIRST_ATTEMPT)).resolves.toBeUndefined();
    expect(logs.join("\n")).toContain("nothing to process");
  });

  it("saves nothing if deleted while its text is being extracted", async () => {
    const id = await newDocument(makeTextPdf(2));
    // Delete the row and file the moment the worker has read the file.
    const deleting = new Proxy(t.storage, {
      get(target, property, receiver) {
        if (property === "read") {
          return async (key: string) => {
            const stream = await target.read(key);
            await db.document.delete({ where: { id } });
            await target.delete(key);
            return stream;
          };
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    await expect(processor(deleting)({ documentId: id }, FIRST_ATTEMPT)).resolves.toBeUndefined();
    expect(await documentRow(id)).toBeNull();
    expect(await db.documentChunk.count()).toBe(0);
    expect(logs.join("\n")).toContain('"result":"gone"');
  });

  it("is treated as deleted, not failed, when the file vanished with the row", async () => {
    const id = await newDocument(makeTextPdf(1));
    const deleting = new Proxy(t.storage, {
      get(target, property, receiver) {
        if (property === "read") {
          return async (key: string) => {
            await db.document.delete({ where: { id } });
            await target.delete(key);
            return target.read(key);
          };
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    await expect(processor(deleting)({ documentId: id }, FIRST_ATTEMPT)).resolves.toBeUndefined();
    expect(logs.join("\n")).toContain("document deleted during processing");
  });

  it("never leaves chunks behind when a delete races the save", async () => {
    const id = await newDocument(makeTextPdf(1));
    await db.document.update({ where: { id }, data: { status: "PROCESSING" } });
    const chunk = {
      chunkIndex: 0,
      pageNumber: 1,
      content: "x",
      startOffset: 0,
      endOffset: 1,
      length: 1,
      overlap: 0,
    };
    const [saved] = await Promise.all([
      saveExtraction(db, id, { pageCount: 1, chunks: [chunk], chunkingSettings: {} }),
      db.document.delete({ where: { id } }),
    ]);
    expect(["saved", "gone"]).toContain(saved);
    expect(await db.documentChunk.count()).toBe(0);
  });
});

// --- crashes and recovery -------------------------------------------------------------

describe("recovery", () => {
  it("finishes a document whose worker was killed halfway", async () => {
    const id = await newDocument(makeTextPdf(2));
    await queue.enqueueProcessing(id);

    // A separate worker process claims the job, then is killed (like a crash
    // or an out-of-memory kill): no clean-up runs, the job stays "active".
    const script = fileURLToPath(new URL("../test/hanging-worker.ts", import.meta.url));
    const child = fork(script, [], {
      execArgv: ["--import", "tsx"],
      env: { ...process.env, TEST_DATABASE_URL: databaseUrl },
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    await new Promise<void>((resolve, reject) => {
      child.on("message", (message) => message === "claimed" && resolve());
      child.once("exit", (code) => reject(new Error(`hanging worker exited early: ${code}`)));
    });
    child.removeAllListeners("exit");
    child.kill("SIGKILL");
    expect((await documentRow(id))?.status).toBe("PROCESSING");

    // This worker picks the job up once the dead one's heartbeat lapses.
    await startWorker(processor());
    await waitFor(async () => (await documentRow(id))?.status === "EXTRACTED", "recovery", 45_000);
    expect(await documentRow(id)).toMatchObject({ processingAttempts: 2 });
    expect((await queuedJobs(db))[0]).toMatchObject({ state: "completed", retryCount: 1 });
  }, 60_000);

  it("queues documents left without a job, such as uploads from before processing existed", async () => {
    const waiting = await newDocument(makeTextPdf(1));
    const stuck = await newDocument(makeTextPdf(1));
    const recent = await newDocument(makeTextPdf(1));
    const done = await newDocument(makeTextPdf(1));
    const hourAgo = new Date(Date.now() - 3_600_000);
    await db.$executeRaw`UPDATE documents SET updated_at = ${hourAgo} WHERE id IN (${waiting}::uuid, ${stuck}::uuid, ${done}::uuid)`;
    await db.document.update({
      where: { id: stuck },
      data: { status: "PROCESSING", processingStartedAt: hourAgo, updatedAt: hourAgo },
    });
    await db.document.update({
      where: { id: done },
      data: { status: "EXTRACTED", updatedAt: hourAgo },
    });

    expect(await sweepUnfinishedDocuments(db, queue)).toBe(2);
    const jobs = await queuedJobs(db);
    expect(jobs.map((job) => job.documentId).sort()).toEqual([waiting, stuck].sort());
    expect(jobs.map((job) => job.documentId)).not.toContain(recent);

    // Sweeping again adds nothing: those jobs are still queued.
    expect(await sweepUnfinishedDocuments(db, queue)).toBe(0);
  });
});
