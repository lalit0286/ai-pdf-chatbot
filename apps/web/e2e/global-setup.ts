import { execFileSync } from "node:child_process";

/**
 * The browser tests write accounts to TEST_DATABASE_URL, never the
 * development database. Refuses to run otherwise, then applies migrations.
 */
export default function globalSetup(): void {
  const testUrl = process.env["TEST_DATABASE_URL"];
  if (!testUrl) throw new Error("TEST_DATABASE_URL is not set (see .env.example).");
  const name = (url: string) => new URL(url).pathname.slice(1);
  if (!/test/i.test(name(testUrl))) {
    throw new Error('Refusing to run: the TEST_DATABASE_URL database name must contain "test".');
  }
  const devUrl = process.env["DATABASE_URL"];
  if (devUrl && new URL(devUrl).host === new URL(testUrl).host && name(devUrl) === name(testUrl)) {
    throw new Error("Refusing to run: TEST_DATABASE_URL and DATABASE_URL are the same database.");
  }
  try {
    execFileSync(
      "pnpm",
      ["--filter", "@pdf-chat/database", "exec", "prisma", "migrate", "deploy"],
      {
        env: { ...process.env, DATABASE_URL: testUrl },
        stdio: "pipe",
      },
    );
  } catch {
    throw new Error(
      "Could not migrate the test database. Run `pnpm test:db` once: it creates the database.",
    );
  }
}
