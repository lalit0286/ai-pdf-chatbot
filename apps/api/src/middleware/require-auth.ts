import type { Request, RequestHandler } from "express";
import type { AccessTokens } from "../modules/auth/access-tokens";
import { AppError } from "../utils/app-error";

export interface AuthContext {
  userId: string;
}

const BEARER = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i;

/**
 * Accepts only `Authorization: Bearer <access token>`. The user ID comes from
 * the verified token and nowhere else: never the body, query or params.
 */
export function requireAuth(accessTokens: AccessTokens): RequestHandler {
  return async (req, res, next) => {
    const match = BEARER.exec(req.get("authorization") ?? "");
    const userId = match?.[1] ? await accessTokens.verify(match[1]) : null;
    if (!userId) {
      // RFC 6750: tells clients which scheme to use.
      res.set("WWW-Authenticate", 'Bearer realm="pdf-chat"');
      next(new AppError("UNAUTHORIZED", "Sign in to continue."));
      return;
    }
    req.auth = { userId };
    next();
  };
}

/**
 * The signed-in user's ID, for handlers behind requireAuth. Fails closed: a
 * route that forgot the middleware answers 401 instead of running unscoped.
 */
export function currentUserId(req: Request): string {
  if (!req.auth) throw new AppError("UNAUTHORIZED", "Sign in to continue.");
  return req.auth.userId;
}
