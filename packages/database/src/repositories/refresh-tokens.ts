// Refresh-token storage: only SHA-256 hashes, never the tokens. Hashing and
// token generation happen in the API; this module only stores and compares.
import type { DatabaseClient } from "../client";

export interface NewRefreshToken {
  userId: string;
  /** A new UUID for a new login, or the predecessor's family on rotation. */
  familyId: string;
  tokenHash: string;
  expiresAt: Date;
}

export interface RotationRequest {
  /** Hash of the token the client presented. */
  tokenHash: string;
  /** Hash of the token that replaces it. */
  nextTokenHash: string;
  nextExpiresAt: Date;
  now: Date;
}

export type RotationResult =
  /** The presented token is now revoked and its successor stored. */
  | { status: "rotated"; userId: string; familyId: string }
  /** Never issued, or already deleted after expiry. */
  | { status: "invalid" }
  /** Issued and never used, but past its expiry. */
  | { status: "expired"; userId: string }
  /** Already revoked: someone is replaying it. The whole family is now revoked. */
  | { status: "reused"; userId: string; familyId: string; revokedCount: number };

export async function createRefreshToken(
  db: DatabaseClient,
  token: NewRefreshToken,
): Promise<void> {
  await db.refreshToken.create({ data: token, select: { id: true } });
}

/**
 * Exchanges a refresh token for a new one in one transaction.
 *
 * The first statement is a conditional UPDATE: it revokes the token only if it
 * is still live. PostgreSQL locks the row, so when two requests present the
 * same token at once, the second waits for the first to commit, re-checks the
 * condition, finds the token revoked and matches nothing. Exactly one wins.
 * The loser is then treated as reuse, which revokes the family, including the
 * token the winner just received: a legitimate client never sends the same
 * token twice (the web app serializes refreshes across tabs).
 */
export function rotateRefreshToken(
  db: DatabaseClient,
  { tokenHash, nextTokenHash, nextExpiresAt, now }: RotationRequest,
): Promise<RotationResult> {
  return db.$transaction(async (tx) => {
    const [current] = await tx.refreshToken.updateManyAndReturn({
      where: { tokenHash, revokedAt: null, expiresAt: { gt: now } },
      data: { revokedAt: now },
      select: { userId: true, familyId: true },
    });

    if (current) {
      await tx.refreshToken.create({
        data: { ...current, tokenHash: nextTokenHash, expiresAt: nextExpiresAt },
        select: { id: true },
      });
      return { status: "rotated", ...current };
    }

    const existing = await tx.refreshToken.findUnique({
      where: { tokenHash },
      select: { userId: true, familyId: true, revokedAt: true },
    });
    if (!existing) return { status: "invalid" };

    if (existing.revokedAt) {
      const { count } = await tx.refreshToken.updateMany({
        where: { familyId: existing.familyId, revokedAt: null },
        data: { revokedAt: now },
      });
      return {
        status: "reused",
        userId: existing.userId,
        familyId: existing.familyId,
        revokedCount: count,
      };
    }

    return { status: "expired", userId: existing.userId };
  });
}

/**
 * Logout: revokes every token of the presented token's login. Returns false
 * when the token is unknown. Other logins of the same user stay signed in.
 */
export async function revokeRefreshTokenFamily(
  db: DatabaseClient,
  tokenHash: string,
  now: Date,
): Promise<boolean> {
  const token = await db.refreshToken.findUnique({
    where: { tokenHash },
    select: { familyId: true },
  });
  if (!token) return false;
  await db.refreshToken.updateMany({
    where: { familyId: token.familyId, revokedAt: null },
    data: { revokedAt: now },
  });
  return true;
}

/**
 * Deletes tokens past their expiry, revoked or not. Revoked tokens that have
 * not expired are kept on purpose: presenting one is how reuse is detected.
 * Uses refresh_tokens_expires_at_idx.
 */
export async function deleteExpiredRefreshTokens(db: DatabaseClient, now: Date): Promise<number> {
  const { count } = await db.refreshToken.deleteMany({ where: { expiresAt: { lte: now } } });
  return count;
}
