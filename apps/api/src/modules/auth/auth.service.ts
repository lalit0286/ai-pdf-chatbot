import { randomUUID } from "node:crypto";
import {
  createRefreshToken,
  createUser,
  findUserById,
  findUserCredentials,
  revokeRefreshTokenFamily,
  rotateRefreshToken,
  updatePasswordHash,
  type DatabaseClient,
  type PublicUser,
} from "@pdf-chat/database";
import type { AuthUser, LoginRequest, RegisterRequest } from "@pdf-chat/shared";
import type { Logger } from "pino";
import type { Env } from "../../config/env";
import { AppError } from "../../utils/app-error";
import type { AccessTokens } from "./access-tokens";
import { createDummyHash, hashNeedsUpgrade, hashPassword, verifyPassword } from "./passwords";
import {
  generateRefreshToken,
  hashRefreshToken,
  type GeneratedRefreshToken,
} from "./refresh-tokens";

/** What a successful register, login or refresh produces. */
export interface IssuedSession {
  accessToken: string;
  expiresIn: number;
  user: AuthUser;
  /** For the cookie only; never put in a response body. */
  refreshToken: GeneratedRefreshToken;
}

export interface AuthService {
  register(input: RegisterRequest): Promise<IssuedSession>;
  login(input: LoginRequest): Promise<IssuedSession>;
  /** Exchanges a refresh token for a new session; the old token stops working. */
  refresh(refreshToken: string): Promise<IssuedSession>;
  /** Ends the login the refresh token belongs to. Unknown tokens are ignored. */
  logout(refreshToken: string): Promise<void>;
  getUser(userId: string): Promise<AuthUser>;
}

export interface AuthServiceDependencies {
  db: DatabaseClient;
  env: Pick<Env, "REFRESH_TOKEN_TTL_DAYS">;
  logger: Logger;
  accessTokens: AccessTokens;
  /** Injectable for tests. */
  now?: () => Date;
}

function toAuthUser(user: PublicUser): AuthUser {
  // Field by field, so nothing added to PublicUser can leak by accident.
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    createdAt: user.createdAt.toISOString(),
  };
}

const invalidCredentials = () =>
  new AppError("INVALID_CREDENTIALS", "The email or password is incorrect.");
const sessionEnded = () =>
  new AppError("UNAUTHORIZED", "Your session has ended. Please sign in again.");

export function createAuthService({
  db,
  env,
  logger,
  accessTokens,
  now = () => new Date(),
}: AuthServiceDependencies): AuthService {
  // Started once, up front, so the first login for an unknown email does not
  // pay for computing it and stand out by its timing.
  const dummyHash = createDummyHash();

  async function issueSession(
    user: PublicUser,
    refreshToken: GeneratedRefreshToken,
  ): Promise<IssuedSession> {
    const { token, expiresIn } = await accessTokens.issue(user.id);
    return { accessToken: token, expiresIn, user: toAuthUser(user), refreshToken };
  }

  /** A new login: a new token family. */
  async function startLogin(user: PublicUser): Promise<IssuedSession> {
    const refreshToken = generateRefreshToken(env.REFRESH_TOKEN_TTL_DAYS, now());
    await createRefreshToken(db, {
      userId: user.id,
      familyId: randomUUID(),
      tokenHash: refreshToken.hash,
      expiresAt: refreshToken.expiresAt,
    });
    return issueSession(user, refreshToken);
  }

  return {
    async register({ name, email, password }) {
      const user = await createUser(db, {
        name,
        email,
        passwordHash: await hashPassword(password),
      });
      if (!user) {
        // Registration necessarily reveals that an email has an account; the
        // register rate limit keeps that from being used to scan for accounts.
        throw new AppError("CONFLICT", "An account with this email already exists.");
      }
      logger.info({ userId: user.id }, "user registered");
      return startLogin(user);
    },

    async login({ email, password }) {
      const user = await findUserCredentials(db, email);
      // Exactly one Argon2 verification on every path, against a dummy hash
      // when the email is unknown: same error, similar timing.
      const valid = await verifyPassword(user?.passwordHash ?? (await dummyHash), password);
      if (!user || !valid) throw invalidCredentials();

      if (hashNeedsUpgrade(user.passwordHash)) {
        await updatePasswordHash(db, user.id, await hashPassword(password));
      }
      const { passwordHash: _hash, ...publicUser } = user;
      return startLogin(publicUser);
    },

    async refresh(presented) {
      const next = generateRefreshToken(env.REFRESH_TOKEN_TTL_DAYS, now());
      const result = await rotateRefreshToken(db, {
        tokenHash: hashRefreshToken(presented),
        nextTokenHash: next.hash,
        nextExpiresAt: next.expiresAt,
        now: now(),
      });

      switch (result.status) {
        case "rotated": {
          const user = await findUserById(db, result.userId);
          if (!user) throw sessionEnded();
          return issueSession(user, next);
        }
        case "reused":
          // IDs only: the token itself is never logged.
          logger.warn(
            { userId: result.userId, familyId: result.familyId, revoked: result.revokedCount },
            "refresh token reuse detected: login revoked",
          );
          throw sessionEnded();
        case "expired":
        case "invalid":
          throw sessionEnded();
      }
    },

    async logout(presented) {
      await revokeRefreshTokenFamily(db, hashRefreshToken(presented), now());
    },

    async getUser(userId) {
      const user = await findUserById(db, userId);
      // A valid token for a deleted account.
      if (!user) throw sessionEnded();
      return toAuthUser(user);
    },
  };
}
