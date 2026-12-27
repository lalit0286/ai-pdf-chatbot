import { createHash, randomBytes } from "node:crypto";
import type { CookieOptions, Request, Response } from "express";
import type { Env } from "../../config/env";

/** 256 random bits, base64url: 43 characters. */
const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface GeneratedRefreshToken {
  /** Sent to the client once, in the cookie. Never stored or logged. */
  token: string;
  /** What the database stores. */
  hash: string;
  expiresAt: Date;
}

/**
 * A plain SHA-256 is enough here, unlike for passwords: the input is 256
 * random bits, so there is nothing to brute-force. It only has to make a
 * leaked database useless for signing in.
 */
export function hashRefreshToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function generateRefreshToken(ttlDays: number, now: Date): GeneratedRefreshToken {
  const token = randomBytes(TOKEN_BYTES).toString("base64url");
  return {
    token,
    hash: hashRefreshToken(token),
    expiresAt: new Date(now.getTime() + ttlDays * 86_400_000),
  };
}

export interface RefreshCookie {
  read(req: Request): string | null;
  set(res: Response, token: GeneratedRefreshToken): void;
  clear(res: Response): void;
}

/**
 * The refresh token's cookie:
 * - HttpOnly: page scripts, including injected ones, cannot read it.
 * - SameSite=Strict: browsers never attach it to cross-site requests.
 * - Path=/api/auth: it is sent to the auth endpoints only.
 * - Secure in production, with the __Secure- prefix so browsers refuse to
 *   accept a same-named cookie set over plain HTTP.
 */
export function createRefreshCookie(env: Pick<Env, "NODE_ENV">): RefreshCookie {
  const secure = env.NODE_ENV === "production";
  const name = secure ? "__Secure-pdf_chat_refresh" : "pdf_chat_refresh";
  const options: CookieOptions = {
    httpOnly: true,
    secure,
    sameSite: "strict",
    path: "/api/auth",
  };

  return {
    read(req) {
      // cookie-parser types its result loosely; narrow it before use.
      const value: unknown = (req.cookies as Record<string, unknown> | undefined)?.[name];
      return typeof value === "string" && TOKEN_PATTERN.test(value) ? value : null;
    },
    set(res, token) {
      res.cookie(name, token.token, { ...options, expires: token.expiresAt });
    },
    clear(res) {
      res.clearCookie(name, options);
    },
  };
}
