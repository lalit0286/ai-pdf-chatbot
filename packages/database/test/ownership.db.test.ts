import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { isPrismaError, PRISMA_ERROR } from "../src/errors";
import type { Document, User } from "../src/generated/prisma/client";
import {
  addMessage,
  createConversation,
  deleteConversation,
  findConversation,
  linkDocuments,
  listConversations,
  listMessages,
  renameConversation,
  unlinkDocument,
  type ConversationWithDocuments,
} from "../src/repositories/conversations";
import {
  deleteDocument,
  findDocument,
  listDocuments,
  updateDocument,
} from "../src/repositories/documents";
import { createTestDocument, createUser, useTestDatabase } from "./helpers";

const db = useTestDatabase();

let alice: User;
let bob: User;
let aliceDoc: Document;
let bobDoc: Document;
let aliceChat: ConversationWithDocuments;
let bobChat: ConversationWithDocuments;

beforeEach(async () => {
  alice = await createUser(db, "Alice");
  bob = await createUser(db, "Bob");
  aliceDoc = await createTestDocument(db, alice.id, "alice.pdf");
  bobDoc = await createTestDocument(db, bob.id, "bob.pdf");
  const chats = await Promise.all([
    createConversation(db, alice.id, { title: "Alice's chat", documentIds: [aliceDoc.id] }),
    createConversation(db, bob.id, { title: "Bob's chat", documentIds: [bobDoc.id] }),
  ]);
  if (!chats[0] || !chats[1]) throw new Error("setup failed");
  [aliceChat, bobChat] = chats;
});

describe("documents", () => {
  it("returns the owner's document", async () => {
    expect((await findDocument(db, alice.id, aliceDoc.id))?.filename).toBe("alice.pdf");
  });

  it("treats another user's document exactly like a missing one", async () => {
    const missing = randomUUID();
    expect(await findDocument(db, bob.id, aliceDoc.id)).toBeNull();
    expect(await findDocument(db, bob.id, missing)).toBeNull();
    expect(await updateDocument(db, bob.id, aliceDoc.id, { filename: "x.pdf" })).toBeNull();
    expect(await updateDocument(db, bob.id, missing, { filename: "x.pdf" })).toBeNull();
    expect(await deleteDocument(db, bob.id, aliceDoc.id)).toBeNull();
    expect(await deleteDocument(db, bob.id, missing)).toBeNull();
  });

  it("leaves the document untouched after another user's update and delete", async () => {
    await updateDocument(db, bob.id, aliceDoc.id, { filename: "stolen.pdf", status: "FAILED" });
    await deleteDocument(db, bob.id, aliceDoc.id);
    expect(await findDocument(db, alice.id, aliceDoc.id)).toEqual(aliceDoc);
  });

  it("lets the owner update and delete", async () => {
    const updated = await updateDocument(db, alice.id, aliceDoc.id, {
      status: "READY",
      pageCount: 3,
    });
    expect(updated).toMatchObject({ status: "READY", pageCount: 3 });
    expect(await deleteDocument(db, alice.id, aliceDoc.id)).not.toBeNull();
    expect(await findDocument(db, alice.id, aliceDoc.id)).toBeNull();
  });

  it("lists only the user's documents, newest first, across pages", async () => {
    const second = await createTestDocument(db, alice.id, "second.pdf");
    const third = await createTestDocument(db, alice.id, "third.pdf");

    const first = await listDocuments(db, alice.id, { limit: 2 });
    expect(first.items.map((d) => d.id)).toEqual([third.id, second.id]);
    expect(first.nextCursor).not.toBeNull();

    const rest = await listDocuments(db, alice.id, { limit: 2, cursor: first.nextCursor! });
    expect(rest.items.map((d) => d.id)).toEqual([aliceDoc.id]);
    expect(rest.nextCursor).toBeNull();

    const bobs = await listDocuments(db, bob.id);
    expect(bobs.items.map((d) => d.id)).toEqual([bobDoc.id]);
  });
});

describe("conversations", () => {
  it("returns the owner's conversation with its documents", async () => {
    const found = await findConversation(db, alice.id, aliceChat.id);
    expect(found?.documents.map((link) => link.document.id)).toEqual([aliceDoc.id]);
  });

  it("treats another user's conversation exactly like a missing one", async () => {
    const missing = randomUUID();
    for (const id of [aliceChat.id, missing]) {
      expect(await findConversation(db, bob.id, id)).toBeNull();
      expect(await renameConversation(db, bob.id, id, "mine now")).toBeNull();
      expect(await deleteConversation(db, bob.id, id)).toBe(false);
      expect(await listMessages(db, bob.id, id)).toBeNull();
      expect(await addMessage(db, bob.id, id, { role: "USER", content: "hi" })).toBeNull();
    }
    expect(await findConversation(db, alice.id, aliceChat.id)).toEqual(aliceChat);
    expect(await listMessages(db, alice.id, aliceChat.id)).toEqual([]);
  });

  it("lists only the user's conversations, most recently active first", async () => {
    const newer = await createConversation(db, alice.id, { title: "Newer" });
    // Timestamps have millisecond precision: without this, "Newer" and the
    // message below can share a millisecond, and the tie-break by id then
    // (correctly) puts "Newer" first, making the test flaky.
    await db.conversation.update({
      where: { id: newer?.id },
      data: { updatedAt: new Date(Date.now() - 60_000) },
    });
    // A new message moves the older conversation back to the top.
    await addMessage(db, alice.id, aliceChat.id, { role: "USER", content: "hi" });

    const page = await listConversations(db, alice.id);
    expect(page.items.map((c) => c.id)).toEqual([aliceChat.id, newer?.id]);
    expect((await listConversations(db, bob.id)).items.map((c) => c.id)).toEqual([bobChat.id]);
  });

  it("stores messages in order, with sources", async () => {
    await addMessage(db, alice.id, aliceChat.id, { role: "USER", content: "What is it?" });
    await addMessage(db, alice.id, aliceChat.id, {
      role: "ASSISTANT",
      content: "A report.",
      sources: [{ documentId: aliceDoc.id, page: 1 }],
    });
    const messages = await listMessages(db, alice.id, aliceChat.id);
    expect(messages?.map((m) => [m.role, m.sources])).toEqual([
      ["USER", null],
      ["ASSISTANT", [{ documentId: aliceDoc.id, page: 1 }]],
    ]);
  });
});

describe("linking documents to conversations", () => {
  async function linkedIds(conversationId: string): Promise<string[]> {
    const links = await db.conversationDocument.findMany({ where: { conversationId } });
    return links.map((link) => link.documentId).sort();
  }

  it("links the user's own documents, and re-linking is a no-op", async () => {
    const extra = await createTestDocument(db, alice.id);
    expect(await linkDocuments(db, alice.id, aliceChat.id, [extra.id, aliceDoc.id])).toBe(1);
    expect(await linkedIds(aliceChat.id)).toEqual([aliceDoc.id, extra.id].sort());
  });

  it("refuses another user's document in the user's own conversation", async () => {
    expect(await linkDocuments(db, bob.id, bobChat.id, [aliceDoc.id])).toBeNull();
    expect(await linkedIds(bobChat.id)).toEqual([bobDoc.id]);
  });

  it("links nothing when any one document is not the user's", async () => {
    const extra = await createTestDocument(db, bob.id);
    expect(await linkDocuments(db, bob.id, bobChat.id, [extra.id, aliceDoc.id])).toBeNull();
    expect(await linkedIds(bobChat.id)).toEqual([bobDoc.id]);
  });

  it("refuses the user's document in another user's conversation", async () => {
    expect(await linkDocuments(db, bob.id, aliceChat.id, [bobDoc.id])).toBeNull();
    expect(await linkedIds(aliceChat.id)).toEqual([aliceDoc.id]);
  });

  it("creates no conversation when a starting document is not the user's", async () => {
    expect(
      await createConversation(db, bob.id, { title: "x", documentIds: [aliceDoc.id] }),
    ).toBeNull();
    expect(await db.conversation.count({ where: { userId: bob.id } })).toBe(1);
  });

  it("only unlinks within the user's own conversations", async () => {
    expect(await unlinkDocument(db, bob.id, aliceChat.id, aliceDoc.id)).toBe(false);
    expect(await linkedIds(aliceChat.id)).toEqual([aliceDoc.id]);
    expect(await unlinkDocument(db, alice.id, aliceChat.id, aliceDoc.id)).toBe(true);
    expect(await linkedIds(aliceChat.id)).toEqual([]);
  });

  it("is enforced by PostgreSQL even when the application is bypassed", async () => {
    // Composite foreign keys: the link's user_id must match both the
    // conversation's and the document's owner.
    for (const userId of [bob.id, alice.id]) {
      const error = await db.conversationDocument
        .create({ data: { conversationId: bobChat.id, documentId: aliceDoc.id, userId } })
        .then(
          () => null,
          (caught: unknown) => caught,
        );
      expect(isPrismaError(error, PRISMA_ERROR.FOREIGN_KEY_VIOLATION)).toBe(true);
    }
  });
});
