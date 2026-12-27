// Helpers for integration tests that run against a real PostgreSQL test
// database. Exported as "@pdf-chat/database/testing"; never imported by
// production code. Like the rest of the package, nothing here reads
// process.env: the caller passes the URLs in.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { DatabaseClient } from "./client";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** host:port/database, with loopback names folded together. */
function databaseIdentity(url: URL): string {
  const host = LOOPBACK.has(url.hostname) ? "loopback" : url.hostname.toLowerCase();
  return `${host}:${url.port || "5432"}/${databaseName(url)}`;
}

function databaseName(url: URL): string {
  return decodeURIComponent(url.pathname.replace(/^\//, ""));
}

function parsePostgresUrl(name: string, value: string): URL {
  if (!URL.canParse(value)) throw new Error(`${name} is not a valid URL.`);
  const url = new URL(value);
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new Error(`${name} must be a postgresql:// URL.`);
  }
  if (!databaseName(url)) throw new Error(`${name} must name a database.`);
  return url;
}

/**
 * Returns the test database URL, or throws if running the tests could touch
 * the development database. Tests TRUNCATE every table, so this refuses when:
 * - TEST_DATABASE_URL is missing,
 * - it names the same server and database as DATABASE_URL (even if the two
 *   strings differ, for example localhost vs 127.0.0.1 or other credentials),
 * - its database name does not contain "test", as a guard against pointing it
 *   at a real database by mistake.
 */
export function resolveTestDatabaseUrl(env: {
  TEST_DATABASE_URL?: string | undefined;
  DATABASE_URL?: string | undefined;
}): string {
  const testValue = env.TEST_DATABASE_URL;
  if (!testValue) {
    throw new Error(
      "TEST_DATABASE_URL is not set. Add it to .env (see .env.example); it must name a separate database.",
    );
  }
  const testUrl = parsePostgresUrl("TEST_DATABASE_URL", testValue);

  if (env.DATABASE_URL) {
    const devUrl = parsePostgresUrl("DATABASE_URL", env.DATABASE_URL);
    if (databaseIdentity(testUrl) === databaseIdentity(devUrl)) {
      throw new Error(
        "Refusing to run: TEST_DATABASE_URL and DATABASE_URL point at the same database. The tests delete all data.",
      );
    }
  }

  if (!/test/i.test(databaseName(testUrl))) {
    throw new Error(
      'Refusing to run: the TEST_DATABASE_URL database name must contain "test". The tests delete all data.',
    );
  }
  return testValue;
}

/** Creates the database if it does not exist. Needs the CREATEDB privilege. */
async function ensureDatabaseExists(url: string): Promise<void> {
  const target = new URL(url);
  const name = databaseName(target);
  // Connect to the maintenance database on the same server to create it.
  const maintenance = new URL(url);
  maintenance.pathname = "/postgres";
  maintenance.search = "";

  const client = new pg.Client({ connectionString: maintenance.toString() });
  await client.connect();
  try {
    const { rowCount } = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (rowCount === 0) {
      // Identifiers cannot be bound as parameters: quote it instead.
      await client.query(`CREATE DATABASE "${name.replaceAll('"', '""')}"`);
    }
  } finally {
    await client.end();
  }
}

/**
 * Creates the test database if needed and applies all migrations to it with
 * `prisma migrate deploy`, the same command production uses.
 */
export async function prepareTestDatabase(url: string): Promise<void> {
  await ensureDatabaseExists(url);
  const packageDir = fileURLToPath(new URL("../", import.meta.url));
  execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
    cwd: packageDir,
    // Inherit PATH and friends; the CLI config never overrides a variable that
    // is already set, so this DATABASE_URL wins over the one in .env.
    env: { ...process.env, DATABASE_URL: url },
    stdio: "pipe",
  });
}

/** Deletes every row. All tables hang off users, so one cascading TRUNCATE clears them. */
export async function resetDatabase(db: DatabaseClient): Promise<void> {
  await db.$executeRaw`TRUNCATE TABLE "users" CASCADE`;
}

/**
 * Locks one refresh-token row from a separate connection, so that requests
 * started meanwhile queue up behind the lock and then run truly at the same
 * time. Without it, "simultaneous" requests often run one after another and
 * a race goes unnoticed. Call the returned function to release the lock.
 */
export async function holdRefreshTokenLock(
  url: string,
  tokenHash: string,
): Promise<() => Promise<void>> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query("BEGIN");
  const { rowCount } = await client.query(
    "SELECT 1 FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE",
    [tokenHash],
  );
  if (rowCount !== 1) throw new Error("no refresh token with that hash to lock");
  return async () => {
    await client.query("COMMIT");
    await client.end();
  };
}

/** Resolves once `count` sessions are waiting for a row lock. */
export async function waitForLockWaiters(db: DatabaseClient, count: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const [row] = await db.$queryRaw<[{ waiting: bigint }]>`
      SELECT count(*) AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (row && Number(row.waiting) >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`expected ${count} sessions waiting for a lock`);
}

/**
 * Holds `LOCK TABLE documents IN EXCLUSIVE MODE` until the returned function
 * is called. Reads still run, but every INSERT waits: requests that each
 * checked the quota pile up at their insert. A test barrier that makes
 * concurrent uploads truly overlap, so a quota check that does not
 * serialise them shows up as an overshoot.
 */
export async function holdDocumentsInsertLock(url: string): Promise<() => Promise<void>> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query("BEGIN");
  await client.query("LOCK TABLE documents IN EXCLUSIVE MODE");
  return async () => {
    await client.query("COMMIT");
    await client.end();
  };
}
