import { randomUUID } from "node:crypto";
import { createDatabaseClient } from "@pdf-chat/database";
import { resolveTestDatabaseUrl } from "@pdf-chat/database/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearJobs, queuedJobs, startTestQueue } from "../test/test-queue";
import type { PgBossJobQueue } from "./pg-boss-queue";

const databaseUrl = resolveTestDatabaseUrl(process.env);
const db = createDatabaseClient(databaseUrl);
let queue: PgBossJobQueue;

beforeAll(async () => {
  queue = await startTestQueue(databaseUrl);
});
afterAll(async () => {
  await queue.stop({ graceful: false });
  await db.$disconnect();
});
beforeEach(() => clearJobs(db));

describe("PgBossJobQueue.enqueueProcessing", () => {
  it("writes the job inside the caller's transaction: it commits with it", async () => {
    const id = randomUUID();
    await db.$transaction(async (tx) => {
      expect(await queue.enqueueProcessing(id, tx)).toBe(true);
      // Not visible outside the transaction until it commits.
      expect(await queuedJobs(db)).toEqual([]);
    });
    expect(await queuedJobs(db)).toEqual([{ state: "created", documentId: id, retryCount: 0 }]);
  });

  it("rolls the job back with the transaction", async () => {
    const failure = new Error("crash after enqueue");
    await expect(
      db.$transaction(async (tx) => {
        await queue.enqueueProcessing(randomUUID(), tx);
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(await queuedJobs(db)).toEqual([]);
  });

  it("keeps one queued job per document, so repeated enqueues are harmless", async () => {
    const id = randomUUID();
    expect(await queue.enqueueProcessing(id)).toBe(true);
    expect(await queue.enqueueProcessing(id)).toBe(false);
    await db.$transaction((tx) => queue.enqueueProcessing(id, tx));
    expect(await queue.enqueueProcessing(randomUUID())).toBe(true);
    expect((await queuedJobs(db)).filter((job) => job.documentId === id)).toHaveLength(1);
  });
});
