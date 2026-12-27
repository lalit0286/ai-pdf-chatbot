import { rateLimit } from "express-rate-limit";
import type { Env } from "../config/env";
import { AppError } from "../utils/app-error";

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
      next(new AppError("RATE_LIMITED", "Too many requests. Please try again shortly."));
    },
  });
}
