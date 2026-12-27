import { fileURLToPath } from "node:url";
import { config } from "dotenv";
import { defineConfig } from "vitest/config";

// Test tooling, not runtime: load the root .env for TEST_DATABASE_URL and
// DATABASE_URL. Variables set in the shell win.
config({ path: fileURLToPath(new URL("../../.env", import.meta.url)), quiet: true });

/**
 * Integration tests against the real test database. Run by `pnpm test:db`.
 * The shared global setup refuses unsafe URLs and migrates the test database.
 */
export default defineConfig({
  test: {
    include: ["src/**/*.db.test.ts"],
    globalSetup: ["../../packages/database/test/global-setup.ts"],
    fileParallelism: false,
    hookTimeout: 60_000,
  },
});
