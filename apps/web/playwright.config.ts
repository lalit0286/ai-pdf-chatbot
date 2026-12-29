// Browser tests for auth, documents and search: a real API, a real worker (with the
// fake embedding provider and the local vector store), a real database and a
// production build of the web app. Run with `pnpm test:e2e` from the root.
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

const rootEnv = fileURLToPath(new URL("../../.env", import.meta.url));
// Tooling, not runtime: TEST_DATABASE_URL and DATABASE_URL come from the root
// .env. Variables already set in the shell win.
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

const API_PORT = Number(process.env["E2E_API_PORT"] ?? 4100);
const WEB_PORT = Number(process.env["E2E_WEB_PORT"] ?? 3100);
export const API_URL = `http://localhost:${API_PORT}`;
export const WEB_URL = `http://localhost:${WEB_PORT}`;
/** Uploads go to a temporary directory, never apps/api/storage. Removed in globalTeardown. */
export const E2E_STORAGE_DIR = path.join(tmpdir(), "pdf-chat-e2e-storage");
/** Small, so the too-large case needs no big fixture. */
export const E2E_UPLOAD_MAX_BYTES = 1024 * 1024;
/** Short, so a test can wait for an access token to expire. */
export const ACCESS_TOKEN_TTL_SECONDS = 5;
/** How long until the API rejects it: the lifetime plus its 5-second clock tolerance. */
export const ACCESS_TOKEN_REJECTED_AFTER_MS = (ACCESS_TOKEN_TTL_SECONDS + 5 + 1) * 1000;

/**
 * The worker's vectors: the local SQLite store, in a temporary directory
 * the API and the worker share. Removed in globalSetup and globalTeardown.
 */
export const E2E_VECTOR_DIR = path.join(tmpdir(), "pdf-chat-e2e-vectors");
export const E2E_VECTOR_STORE_PATH = path.join(E2E_VECTOR_DIR, "vectors.sqlite");

/** Small, so a short test PDF still makes several overlapping chunks. */
export const E2E_CHUNK_SIZE = 200;
export const E2E_CHUNK_OVERLAP = 40;

/** The fake provider scores by shared words: unrelated questions score about 0. */
export const E2E_MIN_SCORE = 0.2;

/** What the API and the worker share: the same database, storage and settings. */
const backendEnv = {
  ...process.env,
  NODE_ENV: "test",
  DATABASE_URL: process.env["TEST_DATABASE_URL"] ?? "",
  JWT_SECRET: "e2e-only-jwt-secret-with-at-least-32-characters",
  STORAGE_LOCAL_DIR: E2E_STORAGE_DIR,
  UPLOAD_MAX_BYTES: String(E2E_UPLOAD_MAX_BYTES),
  CHUNK_SIZE: String(E2E_CHUNK_SIZE),
  CHUNK_OVERLAP: String(E2E_CHUNK_OVERLAP),
  // Phase 7: the fake embedding provider (offline, no key, tests only) and
  // the local vector store, so documents go all the way to Ready.
  EMBEDDING_PROVIDER: "fake",
  EMBEDDING_API_KEY: "",
  VECTOR_STORE: "sqlite",
  VECTOR_STORE_PATH: E2E_VECTOR_STORE_PATH,
  // Phase 8: the fake provider has no measured minimum score; this one
  // separates its shared-word matches from unrelated questions.
  RETRIEVAL_MIN_SCORE: String(E2E_MIN_SCORE),
  // Phase 9: the fake answer model (offline, tests only): it quotes the
  // best-matching passage and cites it.
  LLM_PROVIDER: "fake",
};

export default defineConfig({
  testDir: "e2e",
  globalSetup: "./e2e/global-setup.ts",
  globalTeardown: "./e2e/global-teardown.ts",
  // Tests share one API whose rate limits are raised, but each uses its own account.
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  reporter: [["list"]],
  use: {
    baseURL: WEB_URL,
    trace: "retain-on-failure",
    // E2E_BROWSER_CHANNEL=chrome uses an installed Chrome instead of
    // Playwright's Chromium (`pnpm exec playwright install chromium`).
    ...devices["Desktop Chrome"],
    ...(process.env["E2E_BROWSER_CHANNEL"] && { channel: process.env["E2E_BROWSER_CHANNEL"] }),
  },
  webServer: [
    {
      command: "pnpm --filter @pdf-chat/api exec tsx src/server.ts",
      url: `${API_URL}/api/health/ready`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        ...backendEnv,
        PORT: String(API_PORT),
        LOG_LEVEL: "warn",
        CORS_ORIGINS: WEB_URL,
        ACCESS_TOKEN_TTL_SECONDS: String(ACCESS_TOKEN_TTL_SECONDS),
        RATE_LIMIT_MAX: "100000",
        LOGIN_RATE_LIMIT_MAX: "1000",
        REGISTER_RATE_LIMIT_MAX: "1000",
        REFRESH_RATE_LIMIT_MAX: "1000",
        UPLOAD_RATE_LIMIT_MAX: "1000",
        SEARCH_RATE_LIMIT_MAX: "1000",
        ANSWER_RATE_LIMIT_MAX: "1000",
        USER_STORAGE_QUOTA_BYTES: String(20 * E2E_UPLOAD_MAX_BYTES),
      },
    },
    {
      // The background worker: extracts, chunks and embeds what the API queues. It
      // has no port, so wait for its startup log line instead.
      command: "pnpm --filter @pdf-chat/api exec tsx src/worker.ts",
      wait: { stdout: /worker started/ },
      reuseExistingServer: false,
      timeout: 60_000,
      env: { ...backendEnv, LOG_LEVEL: "info" },
    },
    {
      // Its own build directory, so the regular build and a running
      // `next dev` are left alone. NEXT_PUBLIC_API_URL is baked in at build.
      command: `pnpm exec next build && pnpm exec next start --port ${WEB_PORT}`,
      url: WEB_URL,
      reuseExistingServer: false,
      timeout: 240_000,
      env: {
        ...process.env,
        // The root .env says development; a production build must say production.
        NODE_ENV: "production",
        NEXT_DIST_DIR: ".next-e2e",
        NEXT_PUBLIC_API_URL: API_URL,
      },
    },
  ],
});
