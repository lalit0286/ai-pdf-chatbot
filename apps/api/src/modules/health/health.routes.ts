import { isDatabaseReachable, type DatabaseClient } from "@pdf-chat/database";
import type { HealthResponse, ReadinessResponse } from "@pdf-chat/shared";
import { Router } from "express";
import { AppError } from "../../utils/app-error";

export interface HealthRouterOptions {
  db: DatabaseClient;
  /** How long readiness waits for the database. */
  readyTimeoutMs: number;
}

export function healthRouter({ db, readyTimeoutMs }: HealthRouterOptions): Router {
  const router = Router();

  // Liveness: is the process up? Deliberately touches no dependency, so a
  // database outage never gets the API restarted by an orchestrator.
  router.get("/", (_req, res) => {
    const body: HealthResponse = {
      status: "ok",
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    };
    res.set("Cache-Control", "no-store").json(body);
  });

  // Readiness: can the API serve traffic? Load balancers stop routing here on 503.
  router.get("/ready", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const reachable = await isDatabaseReachable(db, readyTimeoutMs, (error) => {
      // The cause (host, port, driver message) stays in the server log.
      req.log.warn({ err: error }, "readiness check: database unreachable");
    });
    if (!reachable) {
      throw new AppError("SERVICE_UNAVAILABLE", "The service is not ready: database unavailable.");
    }
    const body: ReadinessResponse = { status: "ready", checks: { database: "up" } };
    res.json(body);
  });

  return router;
}
