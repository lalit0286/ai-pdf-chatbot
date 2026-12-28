/**
 * @pdf-chat/database: Prisma schema, migrations, client and ownership-scoped
 * data access. Only apps/api may depend on this package.
 *
 * Nothing here reads process.env: the connection URL is always an argument.
 */
export { createDatabaseClient, isDatabaseReachable } from "./client";
export type { DatabaseClient, DatabaseClientOptions, TransactionClient } from "./client";
export { isDatabaseUnavailable, isPrismaError, PRISMA_ERROR } from "./errors";
export { MAX_PAGE_SIZE } from "./pagination";
export type { Page, PageCursor, PageOptions } from "./pagination";

export { DocumentStatus, MessageRole, Prisma } from "./generated/prisma/client";
export type {
  Conversation,
  ConversationDocument,
  Document,
  DocumentChunk,
  Message,
  RefreshToken,
  User,
} from "./generated/prisma/client";

export * from "./repositories/conversations";
export * from "./repositories/documents";
export * from "./repositories/embedding";
export * from "./repositories/processing";
export * from "./repositories/refresh-tokens";
export * from "./repositories/users";
