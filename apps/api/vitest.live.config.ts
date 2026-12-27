import { fileURLToPath } from "node:url";
import { config } from "dotenv";
import { defineConfig } from "vitest/config";

// Test tooling, not runtime: the embedding settings come from the root .env.
// Variables set in the shell win.
config({ path: fileURLToPath(new URL("../../.env", import.meta.url)), quiet: true });

/**
 * Live tests against the configured embedding provider. They send text to it
 * and cost money, so they run only with `pnpm test:embeddings:live` AND
 * EMBEDDING_LIVE_TEST=1; never in `pnpm check`.
 */
export default defineConfig({
  test: {
    include: ["src/**/*.live.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
