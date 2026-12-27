import { createDatabaseClient } from "@pdf-chat/database";
import { resolveTestDatabaseUrl } from "@pdf-chat/database/testing";
import { readinessResponseSchema } from "@pdf-chat/shared";
import { pino } from "pino";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { loadEnv } from "../../config/env";
import { BASE_TEST_ENV } from "../../test/test-env";
import { createTestStorage } from "../../test/test-storage";
import { unusedQueue } from "../../test/test-queue";

const testStorage = await createTestStorage();
const { storage } = testStorage;
afterAll(() => testStorage.remove());

const env = loadEnv({ ...BASE_TEST_ENV, DATABASE_URL: resolveTestDatabaseUrl(process.env) });
const db = createDatabaseClient(env.DATABASE_URL);
const app = createApp({ env, logger: pino({ level: "silent" }), db, storage, queue: unusedQueue });

afterAll(() => db.$disconnect());

describe("GET /api/health/ready with the database up", () => {
  it("returns 200 and reports the database as up", async () => {
    const res = await request(app).get("/api/health/ready");
    expect(res.status).toBe(200);
    expect(readinessResponseSchema.parse(res.body)).toEqual({
      status: "ready",
      checks: { database: "up" },
    });
  });
});
