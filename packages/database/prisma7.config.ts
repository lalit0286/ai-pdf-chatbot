// Prisma CLI configuration (generate, migrate, studio). Only the CLI reads this
// file: at runtime the API passes the URL to createDatabaseClient().
//
// Prisma 7.10+ names it prisma7.config.ts so that it never clashes with the
// Prisma 8 format, which uses prisma.config.ts.
import { fileURLToPath } from "node:url";
import { config } from "dotenv";
import { defineConfig } from "prisma/config";

// The repo has a single .env at the root. Variables already set in the shell
// win, which is how the test setup points the CLI at the test database.
config({ path: fileURLToPath(new URL("../../.env", import.meta.url)), quiet: true });

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  // Optional so that `prisma generate` works before .env exists (fresh clone).
  // migrate, deploy and studio fail with a clear message when it is missing.
  datasource: { url: process.env["DATABASE_URL"] },
});
