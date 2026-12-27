import {
  loginRequestSchema,
  registerRequestSchema,
  type AuthSessionResponse,
  type MeResponse,
} from "@pdf-chat/shared";
import cookieParser from "cookie-parser";
import { Router, type Response } from "express";
import type { Env } from "../../config/env";
import { authRateLimits } from "../../middleware/rate-limit";
import { currentUserId, requireAuth } from "../../middleware/require-auth";
import { requireAllowedOrigin } from "../../middleware/require-origin";
import { AppError } from "../../utils/app-error";
import type { AccessTokens } from "./access-tokens";
import type { AuthService, IssuedSession } from "./auth.service";
import type { RefreshCookie } from "./refresh-tokens";

export interface AuthRouterOptions {
  env: Env;
  auth: AuthService;
  accessTokens: AccessTokens;
  refreshCookie: RefreshCookie;
}

export function authRouter({ env, auth, accessTokens, refreshCookie }: AuthRouterOptions): Router {
  const router = Router();
  const limits = authRateLimits(env);
  const sameOrigin = requireAllowedOrigin(env);

  // Only the auth endpoints read cookies, so only they parse them.
  router.use(cookieParser());

  // Responses here carry tokens or account data: never cache them.
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  /** The refresh token goes in the cookie; the body gets only the access token. */
  function sendSession(res: Response, session: IssuedSession, status = 200): void {
    refreshCookie.set(res, session.refreshToken);
    const body: AuthSessionResponse = {
      accessToken: session.accessToken,
      tokenType: "Bearer",
      expiresIn: session.expiresIn,
      user: session.user,
    };
    res.status(status).json(body);
  }

  router.post("/register", sameOrigin, limits.register, async (req, res) => {
    sendSession(res, await auth.register(registerRequestSchema.parse(req.body)), 201);
  });

  router.post("/login", sameOrigin, ...limits.login, async (req, res) => {
    sendSession(res, await auth.login(loginRequestSchema.parse(req.body)));
  });

  router.post("/refresh", sameOrigin, limits.refresh, async (req, res) => {
    const presented = refreshCookie.read(req);
    try {
      if (!presented) throw new AppError("UNAUTHORIZED", "Sign in to continue.");
      sendSession(res, await auth.refresh(presented));
    } catch (error) {
      // A token that failed once will never work: stop the browser sending it.
      refreshCookie.clear(res);
      throw error;
    }
  });

  router.post("/logout", sameOrigin, async (req, res) => {
    const presented = refreshCookie.read(req);
    if (presented) await auth.logout(presented);
    refreshCookie.clear(res);
    res.status(204).end();
  });

  router.get("/me", requireAuth(accessTokens), async (req, res) => {
    const body: MeResponse = { user: await auth.getUser(currentUserId(req)) };
    res.json(body);
  });

  return router;
}
