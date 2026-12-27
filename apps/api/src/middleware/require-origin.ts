import type { RequestHandler } from "express";
import type { Env } from "../config/env";
import { AppError } from "../utils/app-error";

/**
 * CSRF defence for endpoints that act on the refresh cookie (or set it).
 *
 * SameSite=Strict already keeps the cookie off cross-site requests. This also
 * covers other origins on the same site (a sibling subdomain, another port),
 * which SameSite treats as same-site. Browsers always send Origin on POST, so
 * a missing header means a non-browser client, which cannot be a CSRF victim;
 * it is refused anyway so the rule stays simple: these endpoints are for the
 * web app only.
 */
export function requireAllowedOrigin(env: Pick<Env, "CORS_ORIGINS">): RequestHandler {
  const allowed = new Set(env.CORS_ORIGINS);
  return (req, _res, next) => {
    const origin = req.get("origin");
    if (origin && allowed.has(origin)) {
      next();
      return;
    }
    next(new AppError("FORBIDDEN", "This request must come from the PDF Chat web app."));
  };
}
