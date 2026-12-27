import { afterAll, beforeEach } from "vitest";
import { createDatabaseClient, type DatabaseClient } from "../src/client";
import type { Document, User } from "../src/generated/prisma/client";
import { createDocument } from "../src/repositories/documents";
import { resetDatabase, resolveTestDatabaseUrl } from "../src/testing";

/** A client for the test database, emptied before each test and closed after the file. */
export function useTestDatabase(): DatabaseClient {
  const db = createDatabaseClient(resolveTestDatabaseUrl(process.env));
  beforeEach(() => resetDatabase(db));
  afterAll(() => db.$disconnect());
  return db;
}

let counter = 0;
const unique = () => `${Date.now().toString(36)}-${(counter++).toString(36)}`;

export function createUser(db: DatabaseClient, name = "Test User"): Promise<User> {
  return db.user.create({
    data: { name, email: `user-${unique()}@example.test`, passwordHash: "not-a-real-hash" },
  });
}

export function createTestDocument(
  db: DatabaseClient,
  userId: string,
  filename = "report.pdf",
): Promise<Document> {
  return createDocument(db, userId, {
    filename,
    originalFilename: filename,
    mimeType: "application/pdf",
    fileSize: 1024,
    storageKey: `documents/${unique()}.pdf`,
  });
}
