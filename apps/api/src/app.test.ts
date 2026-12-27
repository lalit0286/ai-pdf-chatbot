import { createDatabaseClient } from "@pdf-chat/database";
import { apiErrorResponseSchema, healthResponseSchema } from "@pdf-chat/shared";
import express from "express";
import { pino } from "pino";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp } from "./app";
import { loadEnv } from "./config/env";
import { errorHandler } from "./middleware/error-handler";
import { requestLogger } from "./middleware/request-logger";
import { BASE_TEST_ENV } from "./test/test-env";
import { createTestStorage } from "./test/test-storage";
import { unusedQueue } from "./test/test-queue";

const testStorage = await createTestStorage();
const { storage } = testStorage;
afterAll(() => testStorage.remove());

const logger = pino({ level: "silent" });

// Port 1 refuses connections. The client connects lazily, so tests that never
// query the database never notice.
const DATABASE_URL = "postgresql://unused:unused@127.0.0.1:1/unused";

function buildApp(overrides: Record<string, string> = {}) {
  const env = loadEnv({ ...BASE_TEST_ENV, DATABASE_URL, ...overrides });
  return createApp({
    env,
    logger,
    db: createDatabaseClient(env.DATABASE_URL),
    storage,
    queue: unusedQueue,
  });
}

describe("GET /api/health", () => {
  it("returns a body matching the shared contract", async () => {
    const res = await request(buildApp()).get("/api/health");
    expect(res.status).toBe(200);
    expect(healthResponseSchema.parse(res.body).status).toBe("ok");
  });

  it("is not rate limited", async () => {
    const app = buildApp({ RATE_LIMIT_MAX: "1" });
    for (let i = 0; i < 3; i++) {
      expect((await request(app).get("/api/health")).status).toBe(200);
    }
  });
});

describe("error responses", () => {
  it("returns 404 with a request ID that matches the header", async () => {
    const res = await request(buildApp()).get("/api/nope");
    const { error } = apiErrorResponseSchema.parse(res.body);
    expect(res.status).toBe(404);
    expect(error.code).toBe("NOT_FOUND");
    expect(error.requestId).toBe(res.headers["x-request-id"]);
  });

  it("returns 400 for malformed JSON", async () => {
    const res = await request(buildApp())
      .post("/api/nope")
      .set("Content-Type", "application/json")
      .send("{oops");
    expect(res.status).toBe(400);
    expect(apiErrorResponseSchema.parse(res.body).error.code).toBe("BAD_REQUEST");
  });

  it("returns 413 for an oversized JSON body", async () => {
    const res = await request(buildApp())
      .post("/api/nope")
      .send({ text: "x".repeat(200_000) });
    expect(res.status).toBe(413);
    expect(apiErrorResponseSchema.parse(res.body).error.code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("returns 429 once the limit is exceeded", async () => {
    const app = buildApp({ RATE_LIMIT_MAX: "1" });
    expect((await request(app).get("/api/nope")).status).toBe(404);
    const res = await request(app).get("/api/nope");
    expect(res.status).toBe(429);
    expect(apiErrorResponseSchema.parse(res.body).error.code).toBe("RATE_LIMITED");
  });
});

describe("errorHandler", () => {
  const app = express();
  app.use(requestLogger(logger));
  app.get("/crash", async () => {
    await Promise.reject(new Error("password=hunter2"));
  });
  app.get("/invalid", () => {
    z.object({ user: z.object({ email: z.email() }) }).parse({ user: { email: "x" } });
  });
  app.use(errorHandler);

  it("hides the details of an unexpected async error", async () => {
    const res = await request(app).get("/crash");
    expect(res.status).toBe(500);
    expect(apiErrorResponseSchema.parse(res.body).error.code).toBe("INTERNAL_ERROR");
    expect(res.text).not.toContain("hunter2");
  });

  it("reports the field path of a validation error", async () => {
    const res = await request(app).get("/invalid");
    const { error } = apiErrorResponseSchema.parse(res.body);
    expect(res.status).toBe(400);
    expect(error.details?.[0]?.path).toBe("user.email");
  });
});

describe("CORS and security headers", () => {
  it("allows a configured origin with credentials", async () => {
    const res = await request(buildApp()).get("/api/health").set("Origin", "http://localhost:3000");
    expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
  });

  it("sends no allow-origin header to an unknown origin", async () => {
    const res = await request(buildApp()).get("/api/health").set("Origin", "https://evil.test");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("sets security headers and hides the framework", async () => {
    const res = await request(buildApp()).get("/api/health");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });
});

describe("when the database is down", () => {
  it("answers 503 with Retry-After, not 500, and says nothing technical", async () => {
    const res = await request(buildApp())
      .post("/api/auth/register")
      .set("Origin", "http://localhost:3000")
      .send({ name: "Ann", email: "ann@example.test", password: "correct horse battery staple" });
    expect(res.status).toBe(503);
    expect(res.headers["retry-after"]).toBe("5");
    const { error } = apiErrorResponseSchema.parse(res.body);
    expect(error).toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      message: "The service is temporarily unavailable. Please try again in a moment.",
    });
    expect(JSON.stringify(res.body)).not.toMatch(/127\.0\.0\.1|P1001|prisma|postgres/i);
  });
});
