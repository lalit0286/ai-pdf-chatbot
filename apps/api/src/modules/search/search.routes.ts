import { searchRequestSchema } from "@pdf-chat/shared";
import { Router } from "express";
import type { Env } from "../../config/env";
import { searchRateLimit } from "../../middleware/rate-limit";
import { currentUserId, requireAuth } from "../../middleware/require-auth";
import type { AccessTokens } from "../auth/access-tokens";
import type { SearchService } from "./search.service";

export interface SearchRouterOptions {
  env: Env;
  search: SearchService;
  accessTokens: AccessTokens;
}

export function searchRouter({ env, search, accessTokens }: SearchRouterOptions): Router {
  const router = Router();
  router.use(requireAuth(accessTokens));
  router.use((_req, res, next) => {
    // Results quote the user's documents: never cache them.
    res.set("Cache-Control", "private, no-store");
    next();
  });

  /**
   * POST /api/search: the passages of the user's documents closest to a
   * question. POST, not GET, so the question stays out of URLs and logs.
   */
  router.post("/", searchRateLimit(env), async (req, res) => {
    const body = searchRequestSchema.parse(req.body);
    // A client that leaves stops the work: no embedding for nobody.
    const cancel = new AbortController();
    const onClose = () => {
      if (!res.writableFinished) cancel.abort();
    };
    res.on("close", onClose);
    try {
      res.json(await search.search(currentUserId(req), body, { signal: cancel.signal }));
    } catch (error) {
      if (cancel.signal.aborted) return;
      throw error;
    } finally {
      res.off("close", onClose);
    }
  });

  return router;
}
