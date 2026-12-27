import type { HealthResponse } from "@pdf-chat/shared";
import { Router } from "express";

export function healthRouter(): Router {
  const router = Router();

  router.get("/", (_req, res) => {
    const body: HealthResponse = {
      status: "ok",
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    };
    res.set("Cache-Control", "no-store").json(body);
  });

  return router;
}
