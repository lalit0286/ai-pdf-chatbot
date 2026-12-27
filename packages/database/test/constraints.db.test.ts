import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { isPrismaError, PRISMA_ERROR } from "../src/errors";
import { createTestDocument, createUser, useTestDatabase } from "./helpers";

const db = useTestDatabase();

async function expectUniqueViolation(operation: Promise<unknown>): Promise<void> {
  const error = await operation.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(isPrismaError(error, PRISMA_ERROR.UNIQUE_VIOLATION)).toBe(true);
}

describe("unique constraints", () => {
  it("rejects a second user with the same email", async () => {
    const data = { name: "A", email: "same@example.test", passwordHash: "x" };
    await db.user.create({ data });
    await expectUniqueViolation(db.user.create({ data: { ...data, name: "B" } }));
  });

  it("rejects an email that is not lower-cased and trimmed", async () => {
    // So "Same@x" cannot sneak past the unique index on "same@x".
    await expect(
      db.user.create({ data: { name: "A", email: "Mixed@Example.test", passwordHash: "x" } }),
    ).rejects.toThrow(/users_email_normalized_check/);
    await expect(
      db.user.create({ data: { name: "A", email: " padded@example.test", passwordHash: "x" } }),
    ).rejects.toThrow(/users_email_normalized_check/);
  });

  it("rejects a duplicate chunk index within a document, but not across documents", async () => {
    const user = await createUser(db);
    const first = await createTestDocument(db, user.id);
    const second = await createTestDocument(db, user.id);
    const chunk = {
      chunkIndex: 0,
      content: "text",
      pageNumber: 1,
      startOffset: 0,
      endOffset: 4,
      length: 4,
    };

    await db.documentChunk.create({ data: { ...chunk, documentId: first.id } });
    await db.documentChunk.create({ data: { ...chunk, documentId: second.id } });
    await expectUniqueViolation(
      db.documentChunk.create({ data: { ...chunk, documentId: first.id } }),
    );
  });

  it("rejects a duplicate refresh token hash, even for another user", async () => {
    const alice = await createUser(db);
    const bob = await createUser(db);
    const token = {
      tokenHash: "sha256-abc",
      familyId: randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    };

    await db.refreshToken.create({ data: { ...token, userId: alice.id } });
    await expectUniqueViolation(db.refreshToken.create({ data: { ...token, userId: bob.id } }));
  });

  it("rejects a duplicate storage key", async () => {
    const user = await createUser(db);
    const document = await createTestDocument(db, user.id);
    const { userId, filename, originalFilename, mimeType, fileSize, storageKey } = document;
    await expectUniqueViolation(
      db.document.create({
        data: { userId, filename, originalFilename, mimeType, fileSize, storageKey },
      }),
    );
  });

  it.each([
    ["a negative start", { startOffset: -1, endOffset: 4 }, /document_chunks_offsets_check/],
    ["an empty span", { startOffset: 4, endOffset: 4 }, /document_chunks_offsets_check/],
    ["an overlap longer than the chunk", { overlap: 10 }, /document_chunks_overlap_check/],
    ["a negative length", { length: -1 }, /document_chunks_length_check/],
  ])("rejects a chunk with %s", async (_label, change, constraint) => {
    const user = await createUser(db);
    const document = await createTestDocument(db, user.id);
    const chunk = {
      documentId: document.id,
      chunkIndex: 0,
      content: "text",
      pageNumber: 1,
      startOffset: 0,
      endOffset: 4,
      length: 4,
    };
    await expect(db.documentChunk.create({ data: { ...chunk, ...change } })).rejects.toThrow(
      constraint,
    );
  });
});
