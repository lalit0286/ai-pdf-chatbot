import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EXAMPLE_JWT_SECRET, loadEnv } from "./env";

const DATABASE_URL = "postgresql://pdf_chat:hunter2@localhost:5432/pdf_chat";
const JWT_SECRET = "a-random-looking-secret-of-forty-characters";
const REQUIRED = { DATABASE_URL, JWT_SECRET };

describe("loadEnv", () => {
  it("applies defaults when only the required variables are set", () => {
    expect(loadEnv(REQUIRED)).toMatchObject({
      NODE_ENV: "development",
      PORT: 4000,
      CORS_ORIGINS: ["http://localhost:3000"],
      TRUST_PROXY_HOPS: 0,
      DATABASE_URL,
      DATABASE_READY_TIMEOUT_MS: 2_000,
    });
  });

  it("requires DATABASE_URL", () => {
    expect(() => loadEnv({ JWT_SECRET })).toThrow(/DATABASE_URL/);
  });

  it.each(["mysql://u:hunter2@localhost/db", "not a url", "localhost:5432/pdf_chat"])(
    "rejects %j as DATABASE_URL without echoing it",
    (value) => {
      const load = () => loadEnv({ JWT_SECRET, DATABASE_URL: value });
      expect(load).toThrow(/DATABASE_URL: must be a postgresql:\/\/ connection URL/);
      expect(load).not.toThrow(/hunter2|localhost/);
    },
  );

  it("accepts the postgres:// scheme too", () => {
    expect(
      loadEnv({ JWT_SECRET, DATABASE_URL: "postgres://u@db.example.com/app" }).DATABASE_URL,
    ).toBe("postgres://u@db.example.com/app");
  });

  it("parses a comma-separated origin list", () => {
    const env = loadEnv({
      ...REQUIRED,
      CORS_ORIGINS: "http://localhost:3000, https://app.example.com",
    });
    expect(env.CORS_ORIGINS).toEqual(["http://localhost:3000", "https://app.example.com"]);
  });

  it.each(["*", "https://app.example.com/", "app.example.com", ""])(
    "rejects %j as a CORS origin",
    (value) => {
      expect(() => loadEnv({ ...REQUIRED, CORS_ORIGINS: value })).toThrow(/CORS_ORIGINS/);
    },
  );

  it("reports every problem without echoing the values", () => {
    const load = () => loadEnv({ ...REQUIRED, PORT: "not-a-port", LOG_LEVEL: "shouty" });
    expect(load).toThrow(/PORT[\s\S]*LOG_LEVEL/);
    expect(load).not.toThrow(/not-a-port|shouty/);
  });

  describe("authentication settings", () => {
    it("applies token defaults: 15-minute access, 14-day refresh", () => {
      expect(loadEnv(REQUIRED)).toMatchObject({
        ACCESS_TOKEN_TTL_SECONDS: 900,
        REFRESH_TOKEN_TTL_DAYS: 14,
        JWT_ISSUER: "pdf-chat-api",
        JWT_AUDIENCE: "pdf-chat-web",
      });
    });

    it("requires JWT_SECRET", () => {
      expect(() => loadEnv({ DATABASE_URL })).toThrow(/JWT_SECRET/);
    });

    it("rejects a short secret without echoing it", () => {
      const load = () => loadEnv({ DATABASE_URL, JWT_SECRET: "shortsecret123" });
      expect(load).toThrow(/JWT_SECRET: must be at least 32 characters/);
      expect(load).not.toThrow(/shortsecret123/);
    });

    it("refuses exactly the placeholder that .env.example ships", () => {
      const example = readFileSync(new URL("../../../../.env.example", import.meta.url), "utf8");
      expect(example).toContain(`\nJWT_SECRET=${EXAMPLE_JWT_SECRET}\n`);
    });

    it("allows the example secret in development but not in production", () => {
      expect(loadEnv({ DATABASE_URL, JWT_SECRET: EXAMPLE_JWT_SECRET }).JWT_SECRET).toBe(
        EXAMPLE_JWT_SECRET,
      );
      expect(() =>
        loadEnv({ DATABASE_URL, JWT_SECRET: EXAMPLE_JWT_SECRET, NODE_ENV: "production" }),
      ).toThrow(/JWT_SECRET: is the value from .env.example/);
    });

    it.each([
      ["an access lifetime over an hour", { ACCESS_TOKEN_TTL_SECONDS: "3601" }],
      ["a zero access lifetime", { ACCESS_TOKEN_TTL_SECONDS: "0" }],
      ["a refresh lifetime over 90 days", { REFRESH_TOKEN_TTL_DAYS: "91" }],
    ])("rejects %s", (_label, overrides) => {
      expect(() => loadEnv({ ...REQUIRED, ...overrides })).toThrow(/TOKEN_TTL/);
    });
  });

  describe("storage and uploads", () => {
    it("applies defaults: local storage in ./storage, 25 MiB files, 500 MiB per user", () => {
      expect(loadEnv(REQUIRED)).toMatchObject({
        STORAGE_DRIVER: "local",
        STORAGE_LOCAL_DIR: path.resolve("storage"),
        UPLOAD_MAX_BYTES: 25 * 1024 ** 2,
        USER_STORAGE_QUOTA_BYTES: 500 * 1024 ** 2,
      });
    });

    it("resolves a relative storage directory to an absolute path", () => {
      expect(loadEnv({ ...REQUIRED, STORAGE_LOCAL_DIR: "./data/files" }).STORAGE_LOCAL_DIR).toBe(
        path.resolve("data/files"),
      );
    });

    it.each(["./public/uploads", "/srv/app/static", "apps/web/Public/files", "/"])(
      "refuses %j as the storage directory",
      (dir) => {
        expect(() => loadEnv({ ...REQUIRED, STORAGE_LOCAL_DIR: dir })).toThrow(/STORAGE_LOCAL_DIR/);
      },
    );

    it("refuses an unknown driver", () => {
      expect(() => loadEnv({ ...REQUIRED, STORAGE_DRIVER: "s3" })).toThrow(/STORAGE_DRIVER/);
    });

    it("requires the quota to hold at least one maximum-size file", () => {
      expect(() =>
        loadEnv({ ...REQUIRED, UPLOAD_MAX_BYTES: "2000000", USER_STORAGE_QUOTA_BYTES: "1000000" }),
      ).toThrow(/USER_STORAGE_QUOTA_BYTES: must be at least UPLOAD_MAX_BYTES/);
    });

    it("refuses a tiny or non-integer maximum size", () => {
      expect(() => loadEnv({ ...REQUIRED, UPLOAD_MAX_BYTES: "10" })).toThrow(/UPLOAD_MAX_BYTES/);
      expect(() => loadEnv({ ...REQUIRED, UPLOAD_MAX_BYTES: "1.5e6" })).not.toThrow();
      expect(() => loadEnv({ ...REQUIRED, UPLOAD_MAX_BYTES: "1500.5" })).toThrow(
        /UPLOAD_MAX_BYTES/,
      );
    });
  });

  describe("processing", () => {
    it("applies defaults", () => {
      expect(loadEnv(REQUIRED)).toMatchObject({
        WORKER_CONCURRENCY: 2,
        CHUNK_SIZE: 1000,
        CHUNK_OVERLAP: 150,
        PDF_MAX_PAGES: 500,
        PDF_EXTRACTION_TIMEOUT_MS: 120_000,
      });
    });

    it.each([
      [{ CHUNK_SIZE: "500", CHUNK_OVERLAP: "500" }, /CHUNK_OVERLAP: chunk overlap must be smaller/],
      [{ CHUNK_SIZE: "5" }, /CHUNK_SIZE: chunk size must be/],
      [{ CHUNK_OVERLAP: "-1" }, /overlap must be a whole number/],
      [{ WORKER_CONCURRENCY: "0" }, /WORKER_CONCURRENCY/],
    ])("rejects %j", (overrides, message) => {
      expect(() => loadEnv({ ...REQUIRED, ...overrides })).toThrow(message);
    });
  });
});
