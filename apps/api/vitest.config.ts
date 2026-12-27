import { defineConfig } from "vitest/config";

/** Unit tests: no database needed. Run by `pnpm test` and `pnpm check`. */
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // Database tests run with `pnpm test:db`; live provider tests only on
    // purpose, with `pnpm test:embeddings:live`.
    exclude: ["src/**/*.db.test.ts", "src/**/*.live.test.ts"],
  },
});
