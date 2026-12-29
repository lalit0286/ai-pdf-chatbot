import { loginRequestSchema } from "@pdf-chat/shared";
import { rateLimit } from "express-rate-limit";
import type { Request } from "express";
import type { Env } from "../config/env";
import { AppError } from "../utils/app-error";
import { currentUserId } from "./require-auth";

const limited = (message: string) => () => new AppError("RATE_LIMITED", message);

/**
 * General per-IP limit. Counts live in memory, so each API process keeps its
 * own; running several instances needs a shared store.
 */
export function generalRateLimit(env: Pick<Env, "RATE_LIMIT_WINDOW_MS" | "RATE_LIMIT_MAX">) {
  return rateLimit({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    limit: env.RATE_LIMIT_MAX,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, _res, next) => {
      next(limited("Too many requests. Please try again shortly.")());
    },
  });
}

interface AuthLimitOptions {
  limit: number;
  windowMs: number;
  /** Count only failed requests (4xx/5xx). */
  failuresOnly?: boolean;
  keyGenerator?: (req: Request) => string;
  skip?: (req: Request) => boolean;
}

function authLimit({
  limit,
  windowMs,
  failuresOnly = false,
  keyGenerator,
  skip,
}: AuthLimitOptions) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    skipSuccessfulRequests: failuresOnly,
    ...(keyGenerator && { keyGenerator }),
    ...(skip && { skip }),
    handler: (_req, _res, next) => {
      next(limited("Too many attempts. Please wait a few minutes and try again.")());
    },
  });
}

type AuthLimitEnv = Pick<
  Env,
  | "AUTH_RATE_LIMIT_WINDOW_MS"
  | "LOGIN_RATE_LIMIT_MAX"
  | "REGISTER_RATE_LIMIT_MAX"
  | "REFRESH_RATE_LIMIT_MAX"
>;

function emailOf(req: Request): string | null {
  const parsed = loginRequestSchema.shape.email.safeParse((req.body as { email?: unknown })?.email);
  return parsed.success ? parsed.data : null;
}

/** Stricter limits for the auth endpoints, applied on top of the general one. */
export function authRateLimits(env: AuthLimitEnv) {
  const windowMs = env.AUTH_RATE_LIMIT_WINDOW_MS;
  return {
    /**
     * Failed logins per IP, plus failed logins per account. The account limit
     * slows credential stuffing spread over many IPs. Its cost: someone can
     * block logins to an account they know for one window.
     */
    login: [
      authLimit({ limit: env.LOGIN_RATE_LIMIT_MAX, windowMs, failuresOnly: true }),
      authLimit({
        limit: env.LOGIN_RATE_LIMIT_MAX,
        windowMs,
        failuresOnly: true,
        keyGenerator: (req) => `email:${emailOf(req) ?? ""}`,
        // A malformed body fails validation anyway and is covered per IP.
        skip: (req) => emailOf(req) === null,
      }),
    ],
    /** Every registration attempt per IP: each one costs an Argon2 hash. */
    register: authLimit({ limit: env.REGISTER_RATE_LIMIT_MAX, windowMs }),
    /** Generous, since every page load and open tab refreshes once. */
    refresh: authLimit({ limit: env.REFRESH_RATE_LIMIT_MAX, windowMs }),
  };
}

/**
 * Uploads per signed-in user, on top of the general per-IP limit. Mounted
 * after requireAuth, so the key is the verified user ID: users behind one
 * NAT do not share a budget, and one user cannot dodge it by changing IP.
 */
export function uploadRateLimit(
  env: Pick<Env, "UPLOAD_RATE_LIMIT_MAX" | "UPLOAD_RATE_LIMIT_WINDOW_MS">,
) {
  return rateLimit({
    windowMs: env.UPLOAD_RATE_LIMIT_WINDOW_MS,
    limit: env.UPLOAD_RATE_LIMIT_MAX,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => `upload:${currentUserId(req)}`,
    handler: (_req, _res, next) => {
      next(limited("Too many uploads. Please wait a few minutes and try again.")());
    },
  });
}

/**
 * Searches per signed-in user, on top of the general per-IP limit. Each
 * search embeds the question, which costs real work on a local model and
 * money with a hosted one.
 */
export function searchRateLimit(
  env: Pick<Env, "SEARCH_RATE_LIMIT_MAX" | "SEARCH_RATE_LIMIT_WINDOW_MS">,
) {
  return rateLimit({
    windowMs: env.SEARCH_RATE_LIMIT_WINDOW_MS,
    limit: env.SEARCH_RATE_LIMIT_MAX,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => `search:${currentUserId(req)}`,
    handler: (_req, _res, next) => {
      next(limited("Too many searches. Please wait a moment and try again.")());
    },
  });
}

/**
 * Answers per signed-in user, on top of the general per-IP limit. Each one
 * runs the language model, the slowest thing this app does.
 */
export function answerRateLimit(
  env: Pick<Env, "ANSWER_RATE_LIMIT_MAX" | "ANSWER_RATE_LIMIT_WINDOW_MS">,
) {
  return rateLimit({
    windowMs: env.ANSWER_RATE_LIMIT_WINDOW_MS,
    limit: env.ANSWER_RATE_LIMIT_MAX,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => `answer:${currentUserId(req)}`,
    handler: (_req, _res, next) => {
      next(limited("Too many questions. Please wait a moment and try again.")());
    },
  });
}
