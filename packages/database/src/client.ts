import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, type Prisma } from "./generated/prisma/client";

export type DatabaseClient = PrismaClient;
/** The client inside an interactive transaction (db.$transaction(async (tx) => …)). */
export type TransactionClient = Prisma.TransactionClient;

export interface DatabaseClientOptions {
  /** Maximum open connections in the pool. Default 10. */
  maxConnections?: number;
  /**
   * How long to wait for a new connection before failing. Default 5000 ms.
   * Without it a query can hang for minutes when the server is unreachable.
   */
  connectionTimeoutMs?: number;
}

/**
 * Creates a Prisma client backed by a node-postgres pool. The URL is an
 * argument: this package never reads process.env, so the caller decides which
 * database to use (the API passes its validated DATABASE_URL, tests pass the
 * test database). Connections open lazily, on the first query.
 */
export function createDatabaseClient(
  connectionString: string,
  { maxConnections = 10, connectionTimeoutMs = 5_000 }: DatabaseClientOptions = {},
): DatabaseClient {
  const adapter = new PrismaPg({
    connectionString,
    max: maxConnections,
    connectionTimeoutMillis: connectionTimeoutMs,
    // The adapter sends dates as text without a UTC offset, which PostgreSQL
    // reads in the session's time zone. On a server not set to UTC (an
    // installed PostgreSQL in, say, Asia/Kolkata) every stored time would be
    // shifted by hours. Pinning the session to UTC makes them exact.
    options: "-c TimeZone=UTC",
  });
  return new PrismaClient({ adapter });
}

/**
 * Resolves to true when the database answers `SELECT 1` within `timeoutMs`.
 * Never throws: the reason for a failure goes to `onError`, so the caller can
 * log it without exposing connection details in a response.
 */
export async function isDatabaseReachable(
  db: DatabaseClient,
  timeoutMs: number,
  onError?: (error: unknown) => void,
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`database did not answer within ${timeoutMs} ms`));
    }, timeoutMs);
  });

  try {
    await Promise.race([db.$queryRaw`SELECT 1`, timeout]);
    return true;
  } catch (error) {
    onError?.(error);
    return false;
  } finally {
    clearTimeout(timer);
  }
}
