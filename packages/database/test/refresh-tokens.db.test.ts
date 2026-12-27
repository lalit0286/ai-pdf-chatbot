import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createRefreshToken,
  deleteExpiredRefreshTokens,
  revokeRefreshTokenFamily,
  rotateRefreshToken,
} from "../src/repositories/refresh-tokens";
import { holdRefreshTokenLock, resolveTestDatabaseUrl, waitForLockWaiters } from "../src/testing";
import { createUser, useTestDatabase } from "./helpers";

const db = useTestDatabase();
const url = resolveTestDatabaseUrl(process.env);
const inAnHour = () => new Date(Date.now() + 3_600_000);

async function issue(userId: string, familyId = randomUUID(), expiresAt = inAnHour()) {
  const tokenHash = randomUUID();
  await createRefreshToken(db, { userId, familyId, tokenHash, expiresAt });
  return { tokenHash, familyId };
}

const rotate = (tokenHash: string) =>
  rotateRefreshToken(db, {
    tokenHash,
    nextTokenHash: randomUUID(),
    nextExpiresAt: inAnHour(),
    now: new Date(),
  });

describe("rotateRefreshToken", () => {
  it("lets exactly one of several truly simultaneous rotations win", async () => {
    const user = await createUser(db);
    const { tokenHash, familyId } = await issue(user.id);

    // Queue five rotations behind a lock on the row, then let them all go.
    const release = await holdRefreshTokenLock(url, tokenHash);
    const pending = Array.from({ length: 5 }, () => rotate(tokenHash));
    await waitForLockWaiters(db, 5);
    await release();
    const results = await Promise.all(pending);

    expect(results.filter((r) => r.status === "rotated")).toHaveLength(1);
    expect(results.filter((r) => r.status === "reused")).toHaveLength(4);
    // Reuse revoked the family, including the winner's successor.
    expect(await db.refreshToken.count({ where: { familyId, revokedAt: null } })).toBe(0);
  });

  it("reports unknown and expired tokens without revoking anything", async () => {
    const user = await createUser(db);
    const live = await issue(user.id);
    const expired = await issue(user.id, randomUUID(), new Date(Date.now() - 1000));

    expect(await rotate("never-issued")).toEqual({ status: "invalid" });
    expect(await rotate(expired.tokenHash)).toEqual({ status: "expired", userId: user.id });
    expect(await db.refreshToken.count({ where: { revokedAt: { not: null } } })).toBe(0);
    expect((await rotate(live.tokenHash)).status).toBe("rotated");
  });
});

describe("revokeRefreshTokenFamily", () => {
  it("revokes one login and leaves the user's others alone", async () => {
    const user = await createUser(db);
    const laptop = await issue(user.id);
    await issue(user.id, laptop.familyId); // a second token of the same login
    const phone = await issue(user.id);

    expect(await revokeRefreshTokenFamily(db, laptop.tokenHash, new Date())).toBe(true);
    expect(
      await db.refreshToken.count({ where: { familyId: laptop.familyId, revokedAt: null } }),
    ).toBe(0);
    expect((await rotate(phone.tokenHash)).status).toBe("rotated");
    expect(await revokeRefreshTokenFamily(db, "unknown", new Date())).toBe(false);
  });
});

describe("deleteExpiredRefreshTokens", () => {
  it("deletes expired tokens but keeps revoked ones that have not expired", async () => {
    const user = await createUser(db);
    const past = new Date(Date.now() - 1000);
    await issue(user.id, randomUUID(), past);
    const revokedExpired = await issue(user.id, randomUUID(), past);
    const revokedLive = await issue(user.id);
    const live = await issue(user.id);
    await db.refreshToken.updateMany({
      where: { tokenHash: { in: [revokedExpired.tokenHash, revokedLive.tokenHash] } },
      data: { revokedAt: new Date() },
    });

    expect(await deleteExpiredRefreshTokens(db, new Date())).toBe(2);
    const left = await db.refreshToken.findMany({ select: { tokenHash: true } });
    // The revoked, unexpired token stays: presenting it is how reuse is detected.
    expect(left.map((t) => t.tokenHash).sort()).toEqual(
      [revokedLive.tokenHash, live.tokenHash].sort(),
    );
  });
});
