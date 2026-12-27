import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { createDatabaseClient, type DatabaseClient } from "@pdf-chat/database";
import { apiErrorResponseSchema, healthResponseSchema } from "@pdf-chat/shared";
import { pino } from "pino";
import request from "supertest";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { loadEnv } from "../../config/env";
import { BASE_TEST_ENV } from "../../test/test-env";
import { createTestStorage } from "../../test/test-storage";
import { unusedQueue } from "../../test/test-queue";

const testStorage = await createTestStorage();
const { storage } = testStorage;
afterAll(() => testStorage.remove());

const logger = pino({ level: "silent" });
const clients: DatabaseClient[] = [];

function buildApp(databaseUrl: string, readyTimeoutMs = 2_000) {
  const env = loadEnv({
    ...BASE_TEST_ENV,
    DATABASE_URL: databaseUrl,
    DATABASE_READY_TIMEOUT_MS: String(readyTimeoutMs),
  });
  const db = createDatabaseClient(env.DATABASE_URL);
  clients.push(db);
  return createApp({ env, logger, db, storage, queue: unusedQueue });
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((db) => db.$disconnect()));
});

/** A TCP server that accepts connections and never says a word, like a hung database. */
async function startBlackHole() {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => sockets.add(socket)).listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as AddressInfo).port,
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

describe("GET /api/health/ready with the database down", () => {
  const url = "postgresql://ready_user:s3cret-pw@127.0.0.1:1/ready_db";

  it("returns 503 without leaking connection details", async () => {
    const res = await request(buildApp(url)).get("/api/health/ready");

    expect(res.status).toBe(503);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(apiErrorResponseSchema.parse(res.body).error.code).toBe("SERVICE_UNAVAILABLE");
    for (const secret of ["127.0.0.1", "ready_user", "s3cret-pw", "ready_db", "ECONNREFUSED"]) {
      expect(res.text).not.toContain(secret);
    }
  });

  it("answers 503 within the timeout when the database hangs", async () => {
    const blackHole = await startBlackHole();
    try {
      const app = buildApp(`postgresql://u:p@127.0.0.1:${blackHole.port}/db`, 200);
      const started = Date.now();
      const res = await request(app).get("/api/health/ready");

      expect(res.status).toBe(503);
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally {
      blackHole.close();
    }
  });

  it("keeps the liveness check at 200, since it makes no database call", async () => {
    const res = await request(buildApp(url)).get("/api/health");
    expect(res.status).toBe(200);
    expect(healthResponseSchema.parse(res.body).status).toBe("ok");
  });
});
