// Account access for authentication. These are the functions that establish
// who the user is, so unlike the other repositories they are not scoped by a
// caller's userId. Emails must already be normalized (trimmed, lower-cased):
// the users_email_normalized_check constraint rejects anything else.
import type { DatabaseClient } from "../client";
import { isPrismaError, PRISMA_ERROR } from "../errors";

/** A user as it may leave the API. Never includes the password hash. */
export interface PublicUser {
  id: string;
  name: string;
  email: string;
  createdAt: Date;
}

export interface NewUser {
  name: string;
  email: string;
  passwordHash: string;
}

const publicFields = { id: true, name: true, email: true, createdAt: true } as const;

/** Returns null when the email is already registered. */
export async function createUser(db: DatabaseClient, input: NewUser): Promise<PublicUser | null> {
  try {
    return await db.user.create({ data: input, select: publicFields });
  } catch (error) {
    if (isPrismaError(error, PRISMA_ERROR.UNIQUE_VIOLATION)) return null;
    throw error;
  }
}

export function findUserById(db: DatabaseClient, userId: string): Promise<PublicUser | null> {
  return db.user.findUnique({ where: { id: userId }, select: publicFields });
}

/** For operator commands that name a user by email. Normalizes the email itself. */
export function findUserByEmail(db: DatabaseClient, email: string): Promise<PublicUser | null> {
  return db.user.findUnique({ where: { email: email.trim().toLowerCase() }, select: publicFields });
}

/** The only function that returns a password hash: for verifying a login. */
export function findUserCredentials(
  db: DatabaseClient,
  email: string,
): Promise<(PublicUser & { passwordHash: string }) | null> {
  return db.user.findUnique({
    where: { email },
    select: { ...publicFields, passwordHash: true },
  });
}

/** Replaces a hash made with outdated Argon2 parameters after a successful login. */
export async function updatePasswordHash(
  db: DatabaseClient,
  userId: string,
  passwordHash: string,
): Promise<void> {
  await db.user.update({ where: { id: userId }, data: { passwordHash }, select: { id: true } });
}
