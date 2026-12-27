import { defineConfig } from "vitest/config";

/** Unit tests: no database needed. Run by `pnpm test` and `pnpm check`. */
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    exclude: ["src/**/*.db.test.ts"],
  },
});
