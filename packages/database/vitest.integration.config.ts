import { fileURLToPath } from "node:url";
import { config } from "dotenv";
import { defineConfig } from "vitest/config";

// Test tooling, not runtime: load the root .env so TEST_DATABASE_URL and
// DATABASE_URL are available. Variables set in the shell win.
config({ path: fileURLToPath(new URL("../../.env", import.meta.url)), quiet: true });

/** Integration tests against the real test database. Run by `pnpm test:db`. */
export default defineConfig({
  test: {
    include: ["test/**/*.db.test.ts"],
    globalSetup: ["test/global-setup.ts"],
    // Files share one database and truncate it, so they must not overlap.
    fileParallelism: false,
    testTimeout: 15_000,
    hookTimeout: 60_000,
  },
});
