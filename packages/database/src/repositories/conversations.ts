// Ownership-scoped access to conversations, their context documents and their
// messages. Every function takes the caller's userId and filters by it in the
// query itself, so another user's conversation is indistinguishable from a
// missing one: both give null (or false).
import type { DatabaseClient } from "../client";
import { isPrismaError, nullIfNotFound, PRISMA_ERROR } from "../errors";
import type { Conversation, Message, MessageRole, Prisma } from "../generated/prisma/client";
import { pageSize, toPage, type Page, type PageOptions } from "../pagination";

export interface NewConversation {
  title: string;
  /** Documents to use as context. All must belong to the user. */
  documentIds?: string[];
}

export interface NewMessage {
  role: MessageRole;
  content: string;
  /** Citation snapshot for assistant messages. */
  sources?: Prisma.InputJsonValue;
}

const withDocuments = {
  documents: {
    orderBy: { createdAt: "asc" },
    select: {
      createdAt: true,
      document: { select: { id: true, filename: true, status: true, pageCount: true } },
    },
  },
} satisfies Prisma.ConversationInclude;

export type ConversationWithDocuments = Prisma.ConversationGetPayload<{
  include: typeof withDocuments;
}>;

type Tx = Prisma.TransactionClient;

/** True when every ID names a document owned by the user. */
async function ownsAllDocuments(tx: Tx, userId: string, documentIds: string[]): Promise<boolean> {
  if (documentIds.length === 0) return true;
  const owned = await tx.document.count({ where: { userId, id: { in: documentIds } } });
  return owned === documentIds.length;
}

/**
 * A document deleted between the ownership check and the insert makes the
 * composite foreign key fail. Treat that like any other missing document.
 */
async function nullIfForeignKeyFails<T>(operation: Promise<T>): Promise<T | null> {
  try {
    return await operation;
  } catch (error) {
    if (isPrismaError(error, PRISMA_ERROR.FOREIGN_KEY_VIOLATION)) return null;
    throw error;
  }
}

/** Returns null, and creates nothing, if any document is missing or not the user's. */
export function createConversation(
  db: DatabaseClient,
  userId: string,
  { title, documentIds = [] }: NewConversation,
): Promise<ConversationWithDocuments | null> {
  const ids = [...new Set(documentIds)];
  return nullIfForeignKeyFails(
    db.$transaction(async (tx) => {
      if (!(await ownsAllDocuments(tx, userId, ids))) return null;
      const conversation = await tx.conversation.create({ data: { userId, title } });
      await tx.conversationDocument.createMany({
        data: ids.map((documentId) => ({ conversationId: conversation.id, documentId, userId })),
      });
      return tx.conversation.findUniqueOrThrow({
        where: { id: conversation.id },
        include: withDocuments,
      });
    }),
  );
}

export function findConversation(
  db: DatabaseClient,
  userId: string,
  conversationId: string,
): Promise<ConversationWithDocuments | null> {
  return db.conversation.findUnique({
    where: { id_userId: { id: conversationId, userId } },
    include: withDocuments,
  });
}

/** Most recently active first. Uses conversations_user_id_updated_at_id_idx. */
export async function listConversations(
  db: DatabaseClient,
  userId: string,
  { limit, cursor }: PageOptions = {},
): Promise<Page<Conversation>> {
  const size = pageSize(limit);
  const rows = await db.conversation.findMany({
    where: {
      userId,
      ...(cursor && {
        OR: [{ updatedAt: { lt: cursor.at } }, { updatedAt: cursor.at, id: { lt: cursor.id } }],
      }),
    },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    take: size + 1,
  });
  return toPage(rows, size, (row) => row.updatedAt);
}

export function renameConversation(
  db: DatabaseClient,
  userId: string,
  conversationId: string,
  title: string,
): Promise<Conversation | null> {
  return nullIfNotFound(
    db.conversation.update({
      where: { id_userId: { id: conversationId, userId } },
      data: { title },
    }),
  );
}

/** Messages and document links go with it (ON DELETE CASCADE); documents stay. */
export async function deleteConversation(
  db: DatabaseClient,
  userId: string,
  conversationId: string,
): Promise<boolean> {
  const { count } = await db.conversation.deleteMany({ where: { id: conversationId, userId } });
  return count > 0;
}

/**
 * Adds documents to a conversation's context. All or nothing: returns null,
 * and links nothing, if the conversation or any document is missing or not
 * the user's. Otherwise returns how many links were new (re-linking is a no-op).
 */
export function linkDocuments(
  db: DatabaseClient,
  userId: string,
  conversationId: string,
  documentIds: string[],
): Promise<number | null> {
  const ids = [...new Set(documentIds)];
  return nullIfForeignKeyFails(
    db.$transaction(async (tx) => {
      const conversation = await tx.conversation.findUnique({
        where: { id_userId: { id: conversationId, userId } },
        select: { id: true },
      });
      if (!conversation || !(await ownsAllDocuments(tx, userId, ids))) return null;
      const { count } = await tx.conversationDocument.createMany({
        data: ids.map((documentId) => ({ conversationId, documentId, userId })),
        skipDuplicates: true,
      });
      return count;
    }),
  );
}

/** Removes one document from the context. False if there was no such link for this user. */
export async function unlinkDocument(
  db: DatabaseClient,
  userId: string,
  conversationId: string,
  documentId: string,
): Promise<boolean> {
  const { count } = await db.conversationDocument.deleteMany({
    where: { conversationId, documentId, userId },
  });
  return count > 0;
}

/** The conversation's messages, oldest first. Null when the conversation is not the user's. */
export async function listMessages(
  db: DatabaseClient,
  userId: string,
  conversationId: string,
): Promise<Message[] | null> {
  const conversation = await db.conversation.findUnique({
    where: { id_userId: { id: conversationId, userId } },
    select: { messages: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } },
  });
  return conversation?.messages ?? null;
}

/** Appends a message and bumps the conversation's updatedAt. Null when not the user's. */
export function addMessage(
  db: DatabaseClient,
  userId: string,
  conversationId: string,
  { role, content, sources }: NewMessage,
): Promise<Message | null> {
  return db.$transaction(async (tx) => {
    const { count } = await tx.conversation.updateMany({
      where: { id: conversationId, userId },
      data: { updatedAt: new Date() },
    });
    if (count === 0) return null;
    return tx.message.create({
      data: { conversationId, role, content, ...(sources !== undefined && { sources }) },
    });
  });
}
