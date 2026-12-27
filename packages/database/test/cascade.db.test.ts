import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { DatabaseClient } from "../src/client";
import { addMessage, createConversation } from "../src/repositories/conversations";
import { deleteDocument } from "../src/repositories/documents";
import { createTestDocument, createUser, useTestDatabase } from "./helpers";

const db = useTestDatabase();

/** A user with one document (two chunks), one conversation using it (one message) and a token. */
async function createGraph(db: DatabaseClient) {
  const user = await createUser(db);
  const document = await createTestDocument(db, user.id);
  await db.documentChunk.createMany({
    data: [0, 1].map((chunkIndex) => ({
      documentId: document.id,
      chunkIndex,
      content: `chunk ${chunkIndex}`,
      pageNumber: 1,
      startOffset: 0,
      endOffset: 7,
      length: 7,
    })),
  });
  const conversation = await createConversation(db, user.id, {
    title: "Questions",
    documentIds: [document.id],
  });
  if (!conversation) throw new Error("conversation was not created");
  await addMessage(db, user.id, conversation.id, { role: "USER", content: "Hi" });
  await db.refreshToken.create({
    data: {
      userId: user.id,
      familyId: randomUUID(),
      tokenHash: `hash-${user.id}`,
      expiresAt: new Date(),
    },
  });
  return { user, document, conversation };
}

async function counts() {
  const [users, documents, chunks, conversations, links, messages, tokens] = await Promise.all([
    db.user.count(),
    db.document.count(),
    db.documentChunk.count(),
    db.conversation.count(),
    db.conversationDocument.count(),
    db.message.count(),
    db.refreshToken.count(),
  ]);
  return { users, documents, chunks, conversations, links, messages, tokens };
}

describe("cascade deletes", () => {
  it("deleting a user removes everything they own, and nothing of anyone else's", async () => {
    const { user } = await createGraph(db);
    await createGraph(db);

    await db.user.delete({ where: { id: user.id } });

    expect(await counts()).toEqual({
      users: 1,
      documents: 1,
      chunks: 2,
      conversations: 1,
      links: 1,
      messages: 1,
      tokens: 1,
    });
  });

  it("deleting a document removes its chunks and links, but keeps the conversation", async () => {
    const { user, document } = await createGraph(db);

    const deleted = await deleteDocument(db, user.id, document.id);

    // The caller needs these to remove the file and the vectors.
    expect(deleted).toEqual({ id: document.id, storageKey: document.storageKey });
    expect(await counts()).toMatchObject({
      documents: 0,
      chunks: 0,
      links: 0,
      conversations: 1,
      messages: 1,
    });
  });

  it("deleting a conversation removes its messages and links, but keeps the document", async () => {
    const { conversation } = await createGraph(db);

    await db.conversation.delete({ where: { id: conversation.id } });

    expect(await counts()).toMatchObject({
      conversations: 0,
      messages: 0,
      links: 0,
      documents: 1,
      chunks: 2,
    });
  });
});
