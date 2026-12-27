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
