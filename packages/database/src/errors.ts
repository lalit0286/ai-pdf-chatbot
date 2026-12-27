import { Prisma } from "./generated/prisma/client";

/** Prisma error codes this package handles. https://www.prisma.io/docs/orm/reference/error-reference */
export const PRISMA_ERROR = {
  /** Unique constraint failed. */
  UNIQUE_VIOLATION: "P2002",
  /** Foreign key constraint failed. */
  FOREIGN_KEY_VIOLATION: "P2003",
  /** A record the operation depends on was not found (update/delete). */
  RECORD_NOT_FOUND: "P2025",
} as const;

type PrismaErrorCode = (typeof PRISMA_ERROR)[keyof typeof PRISMA_ERROR];

export function isPrismaError(error: unknown, code: PrismaErrorCode): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === code;
}

/** Runs an update/delete and returns null instead of throwing when no row matched. */
export async function nullIfNotFound<T>(operation: Promise<T>): Promise<T | null> {
  try {
    return await operation;
  } catch (error) {
    if (isPrismaError(error, PRISMA_ERROR.RECORD_NOT_FOUND)) return null;
    throw error;
  }
}

/**
 * node-postgres's own messages when it cannot get a connection: they reach
 * the caller as plain Errors, not Prisma errors (seen for a connection
 * timeout, an unreachable host or a dropped connection).
 */
const CONNECTION_FAILURE =
  /connection timeout|timeout exceeded when trying to connect|Connection terminated|ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT/i;

/**
 * True when the error means "the database cannot be used right now" rather
 * than "this query is wrong": the server is down or unreachable, refuses the
 * login, the database does not exist, or no connection came free in time.
 * Callers answer these with 503 (try again later), not 500.
 *
 * - Prisma's P1xxx codes are its connection and setup errors (P1001 cannot
 *   reach the server, P1010 access denied, ...); P2024 is a pool timeout.
 * - The cause chain is followed, as drivers wrap the original error.
 */
export function isDatabaseUnavailable(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    if (current instanceof Prisma.PrismaClientInitializationError) return true;
    if (current instanceof Prisma.PrismaClientKnownRequestError) {
      return current.code.startsWith("P1") || current.code === "P2024";
    }
    if (!(current instanceof Error)) return false;
    const code = "code" in current && typeof current.code === "string" ? current.code : "";
    if (CONNECTION_FAILURE.test(code) || CONNECTION_FAILURE.test(current.message)) return true;
    current = current.cause;
  }
  return false;
}
