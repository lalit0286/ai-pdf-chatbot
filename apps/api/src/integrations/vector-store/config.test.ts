import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadEnv } from "../../config/env";
import { BASE_TEST_ENV } from "../../test/test-env";
import { createVectorStore, vectorStoreWarning } from "./config";
import { MemoryVectorStore } from "./memory-vector-store";

const URL = { DATABASE_URL: "postgresql://u:p@localhost:5432/db" };
const production = {
  ...URL,
  NODE_ENV: "production",
  JWT_SECRET: "a-production-secret-that-is-long-enough-123",
  CORS_ORIGINS: "https://example.test",
};

describe("vector store configuration", () => {
  it("defaults to the local SQLite file, resolved to an absolute path", () => {
    const env = loadEnv({ ...BASE_TEST_ENV, ...URL });
    expect(env.VECTOR_STORE).toBe("sqlite");
    expect(env.VECTOR_STORE_PATH).toBe(path.resolve("storage/vectors/vectors.sqlite"));
  });

  it("allows the in-memory store in tests only", async () => {
    const env = loadEnv({ ...BASE_TEST_ENV, ...URL, VECTOR_STORE: "memory" });
    expect(await createVectorStore(env, "test")).toBeInstanceOf(MemoryVectorStore);
    for (const NODE_ENV of ["development", "production"]) {
      expect(() => loadEnv({ ...production, NODE_ENV, VECTOR_STORE: "memory" })).toThrow(
        /VECTOR_STORE: "memory" is for automated tests only/,
      );
      await expect(createVectorStore(env, NODE_ENV)).rejects.toThrow(/automated tests only/);
    }
  });

  it("rejects an unknown store by name", () => {
    expect(() => loadEnv({ ...BASE_TEST_ENV, ...URL, VECTOR_STORE: "pinecone" })).toThrow(
      /VECTOR_STORE/,
    );
  });

  it("warns when the local store runs in production, and only then", () => {
    expect(vectorStoreWarning(loadEnv(production))).toMatch(/local development store/);
    expect(vectorStoreWarning(loadEnv({ ...BASE_TEST_ENV, ...URL }))).toBeUndefined();
  });
});
