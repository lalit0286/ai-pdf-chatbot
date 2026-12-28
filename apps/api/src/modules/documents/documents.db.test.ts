import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, utimes, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { createDatabaseClient, type DatabaseClient } from "@pdf-chat/database";
import {
  holdDocumentsInsertLock,
  resetDatabase,
  resolveTestDatabaseUrl,
  waitForLockWaiters,
} from "@pdf-chat/database/testing";
import {
  apiErrorResponseSchema,
  chunkListResponseSchema,
  documentListResponseSchema,
  documentResponseSchema,
  type DocumentDto,
  type DocumentResponse,
} from "@pdf-chat/shared";
import type { Express } from "express";
import { pino } from "pino";
import request, { type Response } from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { loadEnv } from "../../config/env";
import type { JobEnqueuer } from "../../jobs/job-queue";
import {
  DELETE_VECTORS_QUEUE,
  EMBED_DOCUMENT_QUEUE,
  PgBossJobQueue,
} from "../../jobs/pg-boss-queue";
import type { FileStorage } from "../../storage/file-storage";
import { makePdf } from "../../test/pdf-fixtures";
import { BASE_TEST_ENV } from "../../test/test-env";
import { clearJobs, queuedJobs, startTestQueue } from "../../test/test-queue";
import { createTestStorage, type TestStorage } from "../../test/test-storage";
import { createAccessTokens } from "../auth/access-tokens";
import { applyCleanup, inspectStorage } from "./storage-cleanup";

const databaseUrl = resolveTestDatabaseUrl(process.env);
const db = createDatabaseClient(databaseUrl);
// The real queue on the test database: uploads write real jobs.
let queue: PgBossJobQueue;
beforeAll(async () => {
  queue = await startTestQueue(databaseUrl);
});
afterAll(async () => {
  await queue.stop({ graceful: false });
  await db.$disconnect();
});

const MAX = 64 * 1024;
const QUOTA = 4 * MAX;

let t: TestStorage;
let logs: string[];
let app: Express;

function buildApp(
  overrides: Record<string, string> = {},
  deps: {
    db?: DatabaseClient;
    storage?: FileStorage;
    queue?: JobEnqueuer;
    embeddingSpace?: string;
  } = {},
): Express {
  const env = loadEnv({
    ...BASE_TEST_ENV,
    DATABASE_URL: databaseUrl,
    RATE_LIMIT_MAX: "10000",
    UPLOAD_RATE_LIMIT_MAX: "10000",
    STORAGE_LOCAL_DIR: t.dir,
    UPLOAD_MAX_BYTES: String(MAX),
    USER_STORAGE_QUOTA_BYTES: String(QUOTA),
    ...overrides,
  });
  const logger = pino({ level: "trace" }, { write: (line: string) => void logs.push(line) });
  return createApp({
    env,
    logger,
    db: deps.db ?? db,
    storage: deps.storage ?? t.storage,
    queue: deps.queue ?? queue,
    embeddingSpace: deps.embeddingSpace,
  });
}

/** The real queue's enqueue methods, to override one of them. */
const queueMethods = (q: PgBossJobQueue): JobEnqueuer => ({
  enqueueProcessing: (id, tx) => q.enqueueProcessing(id, tx),
  enqueueEmbedding: (id, tx) => q.enqueueEmbedding(id, tx),
  enqueueVectorCleanup: (id, tx) => q.enqueueVectorCleanup(id, tx),
});

const tokens = createAccessTokens(loadEnv({ ...BASE_TEST_ENV, DATABASE_URL: databaseUrl }));

interface TestUser {
  id: string;
  auth: string;
}

async function newUser(name = "Ann"): Promise<TestUser> {
  const user = await db.user.create({
    data: { name, email: `${randomUUID()}@example.test`, passwordHash: "not-a-real-hash" },
  });
  return { id: user.id, auth: `Bearer ${(await tokens.issue(user.id)).token}` };
}

beforeEach(async () => {
  await resetDatabase(db);
  await clearJobs(db);
  t = await createTestStorage();
  logs = [];
  app = buildApp();
});
afterEach(() => t.remove());

// --- helpers ---------------------------------------------------------------

function upload(
  user: TestUser,
  bytes: Buffer,
  { filename = "report.pdf", contentType = "application/pdf", target = app } = {},
) {
  return request(target)
    .post("/api/documents")
    .set("Authorization", user.auth)
    .attach("file", bytes, { filename, contentType });
}

/**
 * A multipart body built by hand: test clients "helpfully" strip directories
 * from filenames, which would hide exactly what the path tests need to send.
 * Quotes are escaped as browsers do.
 */
function rawUpload(user: TestUser, bytes: Buffer, filename: string) {
  const boundary = `----boundary-${randomUUID()}`;
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename.replaceAll('"', "%22")}"\r\n` +
        "Content-Type: application/pdf\r\n\r\n",
    ),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return request(app)
    .post("/api/documents")
    .set("Authorization", user.auth)
    .set("Content-Type", `multipart/form-data; boundary=${boundary}`)
    .send(body);
}

function uploaded(res: Response): DocumentDto {
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return documentResponseSchema.parse(res.body).document;
}

function errorCode(res: Response): string {
  return apiErrorResponseSchema.parse(res.body).error.code;
}

/** Every file under the storage root, partial uploads included. */
async function filesOnDisk(): Promise<string[]> {
  const entries = await readdir(t.dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(t.dir, path.join(entry.parentPath, entry.name)))
    .sort();
}

async function expectNothingStored(): Promise<void> {
  expect(await filesOnDisk()).toEqual([]);
  expect(await db.document.count()).toBe(0);
}

async function waitFor(condition: () => Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

// --- upload ----------------------------------------------------------------

describe("POST /api/documents", () => {
  it("stores the exact bytes and creates a row with the initial status", async () => {
    const ann = await newUser();
    const pdf = makePdf({ size: 10_000 });
    const res = await upload(ann, pdf, { filename: "Quarterly report.pdf" });
    const document = uploaded(res);

    expect(document).toMatchObject({
      filename: "Quarterly report.pdf",
      mimeType: "application/pdf",
      fileSize: pdf.length,
      status: "PENDING",
    });
    expect(res.headers.location).toBe(`/api/documents/${document.id}`);
    expect(JSON.stringify(res.body)).not.toMatch(/storageKey|originalFilename|documents\//);

    const row = await db.document.findUniqueOrThrow({ where: { id: document.id } });
    expect(row.userId).toBe(ann.id);
    expect(row.storageKey).toMatch(/^documents\/[0-9a-f-]{36}\.pdf$/);
    const stored = await readFile(path.join(t.dir, row.storageKey));
    expect(stored.equals(pdf)).toBe(true);
    expect(await filesOnDisk()).toEqual([row.storageKey]);
    // Its processing job was queued with it.
    expect(await queuedJobs(db)).toEqual([
      { state: "created", documentId: document.id, retryCount: 0 },
    ]);
  });

  it("requires authentication, and reads none of the body without it", async () => {
    const res = await request(app)
      .post("/api/documents")
      .attach("file", makePdf(), { filename: "a.pdf", contentType: "application/pdf" });
    expect(res.status).toBe(401);
    expect(res.headers["www-authenticate"]).toMatch(/^Bearer/);
    expect(res.headers.connection).toBe("close");
    await expectNothingStored();
  });

  it.each([
    ["a non-PDF declared type", makePdf(), "text/plain", 415, "UNSUPPORTED_MEDIA_TYPE"],
    [
      "a fake PDF",
      Buffer.from("MZ\x90\x00 definitely an exe %%EOF"),
      "application/pdf",
      422,
      "INVALID_FILE",
    ],
    ["an empty file", Buffer.alloc(0), "application/pdf", 422, "INVALID_FILE"],
    [
      "a truncated PDF",
      makePdf({ size: 5000 }).subarray(0, 3000),
      "application/pdf",
      422,
      "INVALID_FILE",
    ],
    [
      "a file over the size limit",
      makePdf({ size: MAX + 1 }),
      "application/pdf",
      413,
      "PAYLOAD_TOO_LARGE",
    ],
  ])("rejects %s and keeps nothing", async (_label, bytes, contentType, status, code) => {
    const ann = await newUser();
    const res = await upload(ann, bytes, { contentType });
    expect(res.status).toBe(status);
    expect(errorCode(res)).toBe(code);
    await expectNothingStored();
  });

  it("accepts a file of exactly the size limit", async () => {
    const ann = await newUser();
    const pdf = makePdf({ size: MAX });
    expect(pdf.length).toBe(MAX);
    expect(uploaded(await upload(ann, pdf)).fileSize).toBe(MAX);
  });

  it("rejects a request whose Content-Length is far over the limit before reading it", async () => {
    const ann = await newUser();
    const res = await upload(ann, makePdf({ size: MAX + 100 * 1024 }));
    expect(res.status).toBe(413);
    expect(res.headers.connection).toBe("close");
    await expectNothingStored();
  });

  it("refuses an upload that would go over the quota, and keeps the earlier files", async () => {
    const ann = await newUser();
    for (let i = 0; i < 4; i++) uploaded(await upload(ann, makePdf({ size: MAX - 1000 })));
    // 4 × (MAX - 1000) used: 4000 bytes left.
    const res = await upload(ann, makePdf({ size: 5000 }));
    expect(res.status).toBe(413);
    expect(errorCode(res)).toBe("QUOTA_EXCEEDED");
    expect(await db.document.count()).toBe(4);
    expect(await filesOnDisk()).toHaveLength(4);
    // Something that fits still goes in.
    uploaded(await upload(ann, makePdf({ size: 3000 })));
  });

  it("counts the quota per user", async () => {
    const ann = await newUser();
    const bob = await newUser("Bob");
    for (let i = 0; i < 4; i++) uploaded(await upload(ann, makePdf({ size: MAX - 1000 })));
    uploaded(await upload(bob, makePdf({ size: MAX - 1000 })));
  });

  it("never lets simultaneous uploads exceed the quota", async () => {
    const ann = await newUser();
    const size = MAX - 1000; // 4 fit in the quota
    // Every upload stores its file and checks the quota, then waits at its
    // INSERT behind this lock, so all six are in flight at once.
    const release = await holdDocumentsInsertLock(databaseUrl);
    const responses = Array.from({ length: 6 }, () =>
      upload(ann, makePdf({ size, text: randomUUID() })).then((res) => res),
    );
    try {
      // The first holds the user's row lock and waits at its insert; the
      // others wait for the row lock. (Without that lock, all six would be
      // waiting at the insert, having each seen zero bytes used.)
      await waitForLockWaiters(db, 6);
    } finally {
      await release();
    }
    const results = await Promise.all(responses);
    const statuses = results.map((res) => res.status).sort();
    expect(statuses).toEqual([201, 201, 201, 201, 413, 413]);

    const { _sum } = await db.document.aggregate({ _sum: { fileSize: true } });
    expect(_sum.fileSize).toBe(4 * size);
    // The rejected ones' files were removed again.
    expect(await filesOnDisk()).toHaveLength(4);
  });

  it("leaves no file and no row when the client aborts mid-upload", async () => {
    const ann = await newUser();
    const server = app.listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      const boundary = "----test-boundary";
      const head = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n` +
          "Content-Type: application/pdf\r\n\r\n",
      );
      const client = httpRequest({
        port,
        method: "POST",
        path: "/api/documents",
        headers: {
          Authorization: ann.auth,
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Content-Length": String(head.length + 50_000),
        },
      });
      client.on("error", () => undefined);
      client.write(head);
      client.write(makePdf({ size: 50_000 }).subarray(0, 20_000));

      // The upload is under way: a partial file exists.
      await waitFor(
        async () => (await filesOnDisk()).some((file) => file.startsWith(".incoming")),
        "the partial file",
      );
      client.destroy();

      await waitFor(async () => (await filesOnDisk()).length === 0, "the partial file to go");
      expect(await db.document.count()).toBe(0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("removes the stored file if the database write fails", async () => {
    const ann = await newUser();
    const broken = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "$transaction") {
          return () => Promise.reject(new Error("connection lost"));
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    const res = await upload(ann, makePdf(), { target: buildApp({}, { db: broken }) });
    expect(res.status).toBe(500);
    expect(errorCode(res)).toBe("INTERNAL_ERROR");
    await expectNothingStored();
  });

  it("creates neither the document nor its file when queueing the job fails", async () => {
    const ann = await newUser();
    const failingQueue: JobEnqueuer = {
      ...queueMethods(queue),
      enqueueProcessing: () => Promise.reject(new Error("job insert failed")),
    };
    const res = await upload(ann, makePdf(), { target: buildApp({}, { queue: failingQueue }) });
    expect(res.status).toBe(500);
    await expectNothingStored();
    expect(await queuedJobs(db)).toEqual([]);
  });

  it("answers 503 and keeps nothing while the queue has not started", async () => {
    const ann = await newUser();
    const notStarted = new PgBossJobQueue({
      connectionString: databaseUrl,
      logger: pino({ level: "silent" }),
      role: "api",
    });
    const res = await upload(ann, makePdf(), { target: buildApp({}, { queue: notStarted }) });
    expect(res.status).toBe(503);
    expect(errorCode(res)).toBe("SERVICE_UNAVAILABLE");
    await expectNothingStored();
  });

  it("refuses two files in one request and keeps neither", async () => {
    const ann = await newUser();
    const res = await request(app)
      .post("/api/documents")
      .set("Authorization", ann.auth)
      .attach("file", makePdf(), { filename: "a.pdf", contentType: "application/pdf" })
      .attach("file", makePdf(), { filename: "b.pdf", contentType: "application/pdf" });
    expect(res.status).toBe(400);
    await expectNothingStored();
  });

  it("refuses a request without the file field, or not multipart", async () => {
    const ann = await newUser();
    const wrongField = await request(app)
      .post("/api/documents")
      .set("Authorization", ann.auth)
      .attach("document", makePdf(), { filename: "a.pdf", contentType: "application/pdf" });
    expect(wrongField.status).toBe(400);

    const noFile = await request(app)
      .post("/api/documents")
      .set("Authorization", ann.auth)
      .field("name", "x");
    expect(noFile.status).toBe(400);

    const json = await request(app)
      .post("/api/documents")
      .set("Authorization", ann.auth)
      .send({ file: "x" });
    expect(json.status).toBe(400);
    await expectNothingStored();
  });

  it.each([
    ["../../../etc/passwd.pdf", "passwd.pdf"],
    ["..\\..\\boot.ini", "boot.ini.pdf"],
    ["Résumé — 日本語 файл.pdf", "Résumé — 日本語 файл.pdf"],
    ["evil\u202Efdp.exe", "evilfdp.exe.pdf"],
    ['quote" and; semicolon.pdf', "quote_ and; semicolon.pdf"],
  ])("never uses the filename %j as a path, and shows it as %j", async (filename, shown) => {
    const ann = await newUser();
    const document = uploaded(await rawUpload(ann, makePdf(), filename));
    expect(document.filename).toBe(shown);
    const row = await db.document.findUniqueOrThrow({ where: { id: document.id } });
    expect(row.storageKey).toMatch(/^documents\/[0-9a-f-]{36}\.pdf$/);
    // Exactly as sent, so with the browser-style %22 for quotes.
    expect(row.originalFilename).toBe(filename.replaceAll('"', "%22"));
    expect(await filesOnDisk()).toEqual([row.storageKey]);
  });

  it("shortens a very long filename", async () => {
    const ann = await newUser();
    const document = uploaded(
      await upload(ann, makePdf(), { filename: `${"a".repeat(3000)}.pdf` }),
    );
    expect(document.filename).toHaveLength(200);
    expect(document.filename.endsWith(".pdf")).toBe(true);
  });

  it("has its own per-user rate limit", async () => {
    const limited = buildApp({ UPLOAD_RATE_LIMIT_MAX: "2" });
    const ann = await newUser();
    const bob = await newUser("Bob");
    uploaded(await upload(ann, makePdf(), { target: limited }));
    uploaded(await upload(ann, makePdf(), { target: limited }));
    const third = await upload(ann, makePdf(), { target: limited });
    expect(third.status).toBe(429);
    expect(errorCode(third)).toBe("RATE_LIMITED");
    // Same IP, another user: a separate budget.
    uploaded(await upload(bob, makePdf(), { target: limited }));
    // Listing is not an upload.
    const list = await request(limited).get("/api/documents").set("Authorization", ann.auth);
    expect(list.status).toBe(200);
  });
});

// --- list ------------------------------------------------------------------

describe("GET /api/documents", () => {
  async function seed(user: TestUser, names: string[]): Promise<DocumentDto[]> {
    const out: DocumentDto[] = [];
    // One at a time, so createdAt follows the order given.
    for (const filename of names) out.push(uploaded(await upload(user, makePdf(), { filename })));
    return out;
  }

  const list = (user: TestUser, query = "") =>
    request(app).get(`/api/documents${query}`).set("Authorization", user.auth);

  it("pages through the user's documents, newest first, with storage used", async () => {
    const ann = await newUser();
    const bob = await newUser("Bob");
    const docs = await seed(ann, ["a.pdf", "b.pdf", "c.pdf", "d.pdf", "e.pdf"]);
    await seed(bob, ["bob.pdf"]);

    const first = documentListResponseSchema.parse((await list(ann, "?pageSize=2")).body);
    expect(first.items.map((d) => d.filename)).toEqual(["e.pdf", "d.pdf"]);
    expect(first).toMatchObject({ page: 1, pageSize: 2, total: 5, totalPages: 3 });
    expect(first.storage).toEqual({
      usedBytes: docs.reduce((sum, d) => sum + d.fileSize, 0),
      quotaBytes: QUOTA,
      maxUploadBytes: MAX,
    });

    const last = documentListResponseSchema.parse((await list(ann, "?pageSize=2&page=3")).body);
    expect(last.items.map((d) => d.filename)).toEqual(["a.pdf"]);
    const past = documentListResponseSchema.parse((await list(ann, "?pageSize=2&page=4")).body);
    expect(past.items).toEqual([]);
  });

  it("searches filenames case-insensitively, with % and _ taken literally", async () => {
    const ann = await newUser();
    await seed(ann, ["Annual Report.pdf", "report_2026.pdf", "100% done.pdf", "notes.pdf"]);
    const names = async (q: string) =>
      documentListResponseSchema
        .parse((await list(ann, `?q=${encodeURIComponent(q)}`)).body)
        .items.map((d) => d.filename)
        .sort();

    expect(await names("REPORT")).toEqual(["Annual Report.pdf", "report_2026.pdf"]);
    expect(await names("%")).toEqual(["100% done.pdf"]);
    expect(await names("t_2")).toEqual(["report_2026.pdf"]);
    expect(await names("missing")).toEqual([]);
    expect(await names("   ")).toHaveLength(4);
  });

  it("filters by status, and validates the query", async () => {
    const ann = await newUser();
    await seed(ann, ["a.pdf"]);
    const pending = documentListResponseSchema.parse((await list(ann, "?status=PENDING")).body);
    expect(pending.total).toBe(1);
    const ready = documentListResponseSchema.parse((await list(ann, "?status=READY")).body);
    expect(ready.total).toBe(0);

    for (const bad of ["?status=DONE", "?page=0", "?pageSize=101", "?page=abc"]) {
      const res = await list(ann, bad);
      expect(res.status, bad).toBe(400);
      expect(errorCode(res)).toBe("VALIDATION_ERROR");
    }
  });
});

// --- one document ----------------------------------------------------------

describe("a single document", () => {
  it("returns metadata without the storage key", async () => {
    const ann = await newUser();
    const document = uploaded(await upload(ann, makePdf()));
    const res = await request(app)
      .get(`/api/documents/${document.id}`)
      .set("Authorization", ann.auth);
    expect(res.status).toBe(200);
    expect(documentResponseSchema.parse(res.body).document).toEqual(document);
    expect(JSON.stringify(res.body)).not.toMatch(/storageKey|documents\//);
    expect(res.headers["cache-control"]).toBe("private, no-store");
  });

  it("streams the file with safe headers, inline or as a download", async () => {
    const ann = await newUser();
    const pdf = makePdf({ size: 4000 });
    const document = uploaded(await rawUpload(ann, pdf, 'Résumé "final".pdf'));
    const file = (query = "") =>
      request(app)
        .get(`/api/documents/${document.id}/file${query}`)
        .set("Authorization", ann.auth)
        .buffer(true)
        .parse((res, done) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => done(null, Buffer.concat(chunks)));
        });

    const res = await file();
    expect(res.status).toBe(200);
    expect((res.body as Buffer).equals(pdf)).toBe(true);
    expect(res.headers).toMatchObject({
      "content-type": "application/pdf",
      "content-length": "4000",
      "accept-ranges": "bytes",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    });
    expect(res.headers["content-disposition"]).toBe(
      `inline; filename="R?sum? _final_.pdf"; filename*=UTF-8''R%C3%A9sum%C3%A9%20_final_.pdf`,
    );
    expect((await file("?download=1")).headers["content-disposition"]).toMatch(/^attachment;/);
  });

  it("answers range requests", async () => {
    const ann = await newUser();
    const pdf = makePdf({ size: 4000 });
    const document = uploaded(await upload(ann, pdf));
    const ranged = (range: string, ifRange?: string) => {
      const req = request(app)
        .get(`/api/documents/${document.id}/file`)
        .set("Authorization", ann.auth)
        .set("Range", range)
        .buffer(true)
        .parse((res, done) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => done(null, Buffer.concat(chunks)));
        });
      return ifRange ? req.set("If-Range", ifRange) : req;
    };

    const head = await ranged("bytes=0-4");
    expect(head.status).toBe(206);
    expect((head.body as Buffer).toString()).toBe("%PDF-");
    expect(head.headers["content-range"]).toBe("bytes 0-4/4000");
    expect(head.headers["content-length"]).toBe("5");

    const tail = await ranged("bytes=-6");
    expect(tail.status).toBe(206);
    expect((tail.body as Buffer).equals(pdf.subarray(-6))).toBe(true);

    const outside = await ranged("bytes=5000-6000");
    expect(outside.status).toBe(416);
    expect(outside.headers["content-range"]).toBe("bytes */4000");

    // Malformed, several ranges, or a stale If-Range: the whole file.
    expect((await ranged("bytes=abc")).status).toBe(200);
    expect((await ranged("bytes=0-1,10-20")).status).toBe(200);
    expect((await ranged("bytes=0-4", '"something-else"')).status).toBe(200);
    expect((await ranged("bytes=0-4", head.headers.etag)).status).toBe(206);
  });

  it("deletes the row and the file", async () => {
    const ann = await newUser();
    const document = uploaded(await upload(ann, makePdf()));
    const res = await request(app)
      .delete(`/api/documents/${document.id}`)
      .set("Authorization", ann.auth);
    expect(res.status).toBe(204);
    await expectNothingStored();
    const again = await request(app)
      .delete(`/api/documents/${document.id}`)
      .set("Authorization", ann.auth);
    expect(again.status).toBe(404);
  });

  it("queues the removal of its vectors in the same transaction", async () => {
    const ann = await newUser();
    const document = uploaded(await upload(ann, makePdf()));
    const res = await request(app)
      .delete(`/api/documents/${document.id}`)
      .set("Authorization", ann.auth);
    expect(res.status).toBe(204);
    expect((await queuedJobs(db, DELETE_VECTORS_QUEUE)).map((job) => job.documentId)).toEqual([
      document.id,
    ]);
  });

  it("deletes nothing when the vector cleanup cannot be queued", async () => {
    const ann = await newUser();
    const failingQueue: JobEnqueuer = {
      ...queueMethods(queue),
      enqueueVectorCleanup: () => Promise.reject(new Error("job insert failed")),
    };
    const target = buildApp({}, { queue: failingQueue });
    const document = uploaded(await upload(ann, makePdf(), { target }));
    const res = await request(target)
      .delete(`/api/documents/${document.id}`)
      .set("Authorization", ann.auth);
    expect(res.status).toBe(500);
    expect(await db.document.count({ where: { id: document.id } })).toBe(1);
    expect(await filesOnDisk()).toHaveLength(1);
  });

  it("shows needsReindex for a READY document embedded in another space", async () => {
    const ann = await newUser();
    const target = buildApp({}, { embeddingSpace: "space-now" });
    const current = uploaded(await upload(ann, makePdf(), { target }));
    const old = uploaded(await upload(ann, makePdf(), { target }));
    const waiting = uploaded(await upload(ann, makePdf(), { target }));
    const embeddedAt = new Date();
    await db.document.update({
      where: { id: current.id },
      data: { status: "READY", embeddingSpace: "space-now", embeddedAt },
    });
    await db.document.update({
      where: { id: old.id },
      data: { status: "READY", embeddingSpace: "space-before", embeddedAt },
    });
    const get = async (id: string) =>
      (await request(target).get(`/api/documents/${id}`).set("Authorization", ann.auth))
        .body as DocumentResponse;
    expect((await get(current.id)).document).toMatchObject({
      needsReindex: false,
      embeddedAt: embeddedAt.toISOString(),
    });
    expect((await get(old.id)).document.needsReindex).toBe(true);
    expect((await get(waiting.id)).document).toMatchObject({
      needsReindex: false,
      embeddedAt: null,
    });
    // Without a configured provider nothing can be judged: never "needs reindex".
    const unknown = (
      await request(app).get(`/api/documents/${old.id}`).set("Authorization", ann.auth)
    ).body as DocumentResponse;
    expect(unknown.document.needsReindex).toBe(false);
  });

  it("keeps the delete, and logs the orphan, when removing the file fails", async () => {
    const ann = await newUser();
    const failing: FileStorage = Object.assign(Object.create(t.storage) as FileStorage, {
      delete: () => Promise.reject(new Error("disk unavailable")),
    });
    const target = buildApp({}, { storage: failing });
    const document = uploaded(await upload(ann, makePdf(), { target }));
    const row = await db.document.findUniqueOrThrow({ where: { id: document.id } });

    const res = await request(target)
      .delete(`/api/documents/${document.id}`)
      .set("Authorization", ann.auth);
    expect(res.status).toBe(204);
    expect(await db.document.count()).toBe(0);
    expect(await filesOnDisk()).toEqual([row.storageKey]);

    const entry = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((line) => line.storageKey === row.storageKey);
    expect(entry).toMatchObject({ level: 50, documentId: document.id });
    expect(entry?.msg).toMatch(/orphan/);

    // Recoverable: the cleanup command finds the file and removes it.
    const report = await inspectStorage({
      db,
      storage: t.storage,
      minAgeMs: 0,
      now: new Date(Date.now() + 1000),
    });
    expect(report.orphanFiles.map((file) => file.key)).toEqual([row.storageKey]);
    await applyCleanup({ db, storage: t.storage }, report);
    expect(await filesOnDisk()).toEqual([]);
  });

  it("reports a row whose file is missing as 404, and logs it", async () => {
    const ann = await newUser();
    const document = uploaded(await upload(ann, makePdf()));
    const row = await db.document.findUniqueOrThrow({ where: { id: document.id } });
    await t.storage.delete(row.storageKey);
    const res = await request(app)
      .get(`/api/documents/${document.id}/file`)
      .set("Authorization", ann.auth);
    expect(res.status).toBe(404);
    expect(logs.some((line) => line.includes("document row has no stored file"))).toBe(true);
  });

  it("gives another user's document the same 404 as a missing one", async () => {
    const ann = await newUser();
    const mallory = await newUser("Mallory");
    const document = uploaded(await upload(ann, makePdf()));
    const missing = randomUUID();

    for (const [method, suffix] of [
      ["get", ""],
      ["get", "/file"],
      ["delete", ""],
    ] as const) {
      const theirs = await request(app)
        [method](`/api/documents/${document.id}${suffix}`)
        .set("Authorization", mallory.auth);
      const absent = await request(app)
        [method](`/api/documents/${missing}${suffix}`)
        .set("Authorization", mallory.auth);
      expect(theirs.status).toBe(404);
      const { code, message } = apiErrorResponseSchema.parse(absent.body).error;
      expect(apiErrorResponseSchema.parse(theirs.body).error).toMatchObject({ code, message });
    }
    const list = documentListResponseSchema.parse(
      (await request(app).get("/api/documents").set("Authorization", mallory.auth)).body,
    );
    expect(list.total).toBe(0);
    expect(list.storage.usedBytes).toBe(0);

    // Still there for its owner.
    expect(await db.document.count()).toBe(1);
    expect(await filesOnDisk()).toHaveLength(1);
  });

  it("treats an ID that is not a UUID as missing", async () => {
    const ann = await newUser();
    for (const id of ["not-a-uuid", "..%2F..%2Fetc%2Fpasswd", "1"]) {
      const res = await request(app).get(`/api/documents/${id}`).set("Authorization", ann.auth);
      expect(res.status, id).toBe(404);
    }
  });
});

// --- cleanup command -------------------------------------------------------

describe("storage cleanup", () => {
  it("finds orphan files, stale partial uploads and rows without files; ignores recent ones", async () => {
    const ann = await newUser();
    const kept = uploaded(await upload(ann, makePdf()));
    const lost = uploaded(await upload(ann, makePdf()));
    const lostRow = await db.document.findUniqueOrThrow({ where: { id: lost.id } });
    await t.storage.delete(lostRow.storageKey);

    const old = new Date(Date.now() - 2 * 60 * 60_000);
    const orphan = path.join(t.dir, "documents", `${randomUUID()}.pdf`);
    await writeFile(orphan, "orphan");
    await utimes(orphan, old, old);
    const recentOrphan = path.join(t.dir, "documents", `${randomUUID()}.pdf`);
    await writeFile(recentOrphan, "maybe an upload in progress");
    const stalePart = path.join(t.dir, ".incoming", `${randomUUID()}.part`);
    await writeFile(stalePart, "crashed");
    await utimes(stalePart, old, old);
    const livePart = path.join(t.dir, ".incoming", `${randomUUID()}.part`);
    await writeFile(livePart, "streaming");
    // The kept document's file is old too: it must still be left alone.
    const keptRow = await db.document.findUniqueOrThrow({ where: { id: kept.id } });
    await utimes(path.join(t.dir, keptRow.storageKey), old, old);

    const report = await inspectStorage({ db, storage: t.storage });
    expect(report.orphanFiles.map((f) => path.join(t.dir, f.key))).toEqual([orphan]);
    expect(report.staleIncomplete.map((f) => path.join(t.dir, ".incoming", f.key))).toEqual([
      stalePart,
    ]);
    expect(report.missingFiles).toEqual([
      { documentId: lost.id, userId: ann.id, storageKey: lostRow.storageKey },
    ]);
    expect(report.skippedRecent).toBe(2);

    // A report changes nothing.
    expect(await filesOnDisk()).toHaveLength(5);

    const result = await applyCleanup({ db, storage: t.storage }, report);
    expect(result).toEqual({ deletedFiles: 1, deletedIncomplete: 1 });
    const left = (await filesOnDisk()).map((f) => path.join(t.dir, f)).sort();
    expect(left).toEqual([path.join(t.dir, keptRow.storageKey), livePart, recentOrphan].sort());
    // Rows are never deleted.
    expect(await db.document.count()).toBe(2);
  });

  it("does not delete a file that got its row after the report", async () => {
    const ann = await newUser();
    const key = `documents/${randomUUID()}.pdf`;
    await mkdir(path.join(t.dir, "documents"));
    await writeFile(path.join(t.dir, key), "x");
    const report = await inspectStorage({
      db,
      storage: t.storage,
      minAgeMs: 0,
      now: new Date(Date.now() + 1000),
    });
    expect(report.orphanFiles).toHaveLength(1);
    await db.document.create({
      data: {
        userId: ann.id,
        filename: "x.pdf",
        originalFilename: "x.pdf",
        mimeType: "application/pdf",
        fileSize: 1,
        storageKey: key,
      },
    });
    expect((await applyCleanup({ db, storage: t.storage }, report)).deletedFiles).toBe(0);
    expect(await filesOnDisk()).toEqual([key]);
  });
});

// --- processing endpoints ----------------------------------------------------

describe("POST /api/documents/:id/retry", () => {
  async function failedDocument(user: TestUser): Promise<DocumentDto> {
    const document = uploaded(await upload(user, makePdf()));
    await clearJobs(db); // its first job ran and finished
    await db.document.update({
      where: { id: document.id },
      data: {
        status: "FAILED",
        processingError: "This PDF is password-protected.",
        processingAttempts: 1,
      },
    });
    return document;
  }
  const retry = (user: TestUser, id: string) =>
    request(app).post(`/api/documents/${id}/retry`).set("Authorization", user.auth);

  it("queues a failed document again: 202, back to Queued, error cleared", async () => {
    const ann = await newUser();
    const document = await failedDocument(ann);
    const res = await retry(ann, document.id);
    expect(res.status).toBe(202);
    expect(documentResponseSchema.parse(res.body).document).toMatchObject({
      id: document.id,
      status: "PENDING",
      processingError: null,
    });
    expect(await queuedJobs(db)).toEqual([
      { state: "created", documentId: document.id, retryCount: 0 },
    ]);
    expect(
      (await db.document.findUniqueOrThrow({ where: { id: document.id } })).processingAttempts,
    ).toBe(0);
  });

  it("is safe against double clicks: simultaneous retries queue one job", async () => {
    const ann = await newUser();
    const document = await failedDocument(ann);
    const responses = await Promise.all(Array.from({ length: 5 }, () => retry(ann, document.id)));
    expect(responses.map((res) => res.status)).toEqual([202, 202, 202, 202, 202]);
    expect(await queuedJobs(db)).toHaveLength(1);
  });

  it("refuses a document that has not failed, and changes nothing", async () => {
    const ann = await newUser();
    const document = uploaded(await upload(ann, makePdf()));
    await db.document.update({ where: { id: document.id }, data: { status: "READY" } });
    const res = await retry(ann, document.id);
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe("CONFLICT");
    expect((await db.document.findUniqueOrThrow({ where: { id: document.id } })).status).toBe(
      "READY",
    );
  });

  it("sends a document that failed while embedding back to embedding, keeping its chunks", async () => {
    const ann = await newUser();
    const document = uploaded(await upload(ann, makePdf()));
    await clearJobs(db);
    await db.document.update({
      where: { id: document.id },
      data: {
        status: "FAILED",
        processingError: "quota",
        embeddingAttempts: 5,
        chunks: {
          create: [
            { chunkIndex: 0, pageNumber: 1, content: "x", startOffset: 0, endOffset: 1, length: 1 },
          ],
        },
      },
    });
    const res = await retry(ann, document.id);
    expect(res.status).toBe(202);
    expect(await db.document.findUniqueOrThrow({ where: { id: document.id } })).toMatchObject({
      status: "EXTRACTED",
      processingError: null,
      embeddingAttempts: 0,
    });
    expect(await db.documentChunk.count({ where: { documentId: document.id } })).toBe(1);
    expect(await queuedJobs(db)).toEqual([]);
    expect((await queuedJobs(db, EMBED_DOCUMENT_QUEUE)).map((job) => job.documentId)).toEqual([
      document.id,
    ]);
  });

  it("answers 202 without a second job while the document is already queued", async () => {
    const ann = await newUser();
    const document = uploaded(await upload(ann, makePdf()));
    expect((await retry(ann, document.id)).status).toBe(202);
    expect(await queuedJobs(db)).toHaveLength(1);
  });

  it("is for the owner only: another user gets the same 404 as a missing document", async () => {
    const ann = await newUser("Ann");
    const bob = await newUser("Bob");
    const document = await failedDocument(ann);
    const theirs = await retry(bob, document.id);
    const missing = await retry(bob, randomUUID());
    expect([theirs.status, missing.status]).toEqual([404, 404]);
    // Same code and message: nothing tells "not yours" from "not there".
    const { code, message } = apiErrorResponseSchema.parse(missing.body).error;
    expect(apiErrorResponseSchema.parse(theirs.body).error).toMatchObject({ code, message });
    expect((await db.document.findUniqueOrThrow({ where: { id: document.id } })).status).toBe(
      "FAILED",
    );
    expect(await queuedJobs(db)).toEqual([]);
    expect((await retry(bob, "not-a-uuid")).status).toBe(404);
    expect((await request(app).post(`/api/documents/${document.id}/retry`)).status).toBe(401);
  });
});

describe("GET /api/documents/:id/chunks", () => {
  async function extractedDocument(user: TestUser, chunkCount: number): Promise<DocumentDto> {
    const document = uploaded(await upload(user, makePdf()));
    await db.document.update({
      where: { id: document.id },
      data: {
        status: "EXTRACTED",
        pageCount: 2,
        chunkingSettings: { size: 100, overlap: 10, lengthUnit: "characters", version: 1 },
      },
    });
    await db.documentChunk.createMany({
      data: Array.from({ length: chunkCount }, (_, i) => ({
        documentId: document.id,
        chunkIndex: i,
        pageNumber: i < chunkCount / 2 ? 1 : 2,
        content: `chunk ${i} text`,
        startOffset: i * 10,
        endOffset: i * 10 + 12,
        length: 12,
        overlap: i === 0 ? 0 : 3,
      })),
    });
    return document;
  }
  const chunks = (user: TestUser, id: string, query = "") =>
    request(app).get(`/api/documents/${id}/chunks${query}`).set("Authorization", user.auth);

  it("pages through the chunks in order, with the settings that made them", async () => {
    const ann = await newUser();
    const document = await extractedDocument(ann, 25);
    const first = chunkListResponseSchema.parse((await chunks(ann, document.id)).body);
    expect(first).toMatchObject({ page: 1, pageSize: 20, total: 25, totalPages: 2 });
    expect(first.chunkingSettings).toEqual({
      size: 100,
      overlap: 10,
      lengthUnit: "characters",
      version: 1,
    });
    expect(first.items.map((chunk) => chunk.index)).toEqual(
      Array.from({ length: 20 }, (_, i) => i),
    );
    expect(first.items[1]).toMatchObject({
      pageNumber: 1,
      text: "chunk 1 text",
      startOffset: 10,
      endOffset: 22,
      length: 12,
      overlap: 3,
    });
    expect(JSON.stringify(first)).not.toMatch(/documentId|embedding/);

    const second = chunkListResponseSchema.parse((await chunks(ann, document.id, "?page=2")).body);
    expect(second.items.map((chunk) => chunk.index)).toEqual([20, 21, 22, 23, 24]);
  });

  it("is empty, with no settings, before the text is extracted", async () => {
    const ann = await newUser();
    const document = uploaded(await upload(ann, makePdf()));
    const body = chunkListResponseSchema.parse((await chunks(ann, document.id)).body);
    expect(body).toMatchObject({ items: [], total: 0, totalPages: 0, chunkingSettings: null });
  });

  it("validates the page size", async () => {
    const ann = await newUser();
    const document = await extractedDocument(ann, 1);
    expect((await chunks(ann, document.id, "?pageSize=101")).status).toBe(400);
    expect((await chunks(ann, document.id, "?page=0")).status).toBe(400);
  });

  it("is for the owner only", async () => {
    const ann = await newUser("Ann");
    const bob = await newUser("Bob");
    const document = await extractedDocument(ann, 3);
    const theirs = await chunks(bob, document.id);
    const missing = await chunks(bob, randomUUID());
    expect([theirs.status, missing.status]).toEqual([404, 404]);
    // Same code and message: nothing tells "not yours" from "not there".
    const { code, message } = apiErrorResponseSchema.parse(missing.body).error;
    expect(apiErrorResponseSchema.parse(theirs.body).error).toMatchObject({ code, message });
    expect(JSON.stringify(theirs.body)).not.toContain("chunk 0");
    expect((await request(app).get(`/api/documents/${document.id}/chunks`)).status).toBe(401);
  });
});
